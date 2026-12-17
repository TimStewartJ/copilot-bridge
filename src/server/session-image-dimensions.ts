import { basename } from "node:path";
import { isValidImageDimensions, type ImageDimensions } from "../shared/image-dimensions.js";
import { parseSessionImageUrl, type SessionImageUrlKind } from "../shared/image-url.js";
import type { TransformedEntry } from "./event-transform.js";
import { readImageDimensionsFromFile } from "./image-dimensions.js";
import {
  inferOutboundAttachmentMimeType,
  isInlineRenderableAttachment,
  resolveOutboundAttachment,
  resolveSessionGeneratedImage,
  resolveSessionUploadedFile,
} from "./outbound-attachments.js";
import { isCanonicalArtifactId, resolveVisualArtifactForOwner, sessionVisualOwner } from "./visual-artifacts.js";

const MAX_ENRICH_LOOKUPS = 100;
const GENERATED_ARTIFACT_PREFIX = "generated-";
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g;
const MARKDOWN_LINK_RE = /(?<!!)\[[^\]]*\]\(([^)\s]+)\)/g;
// agent-text-audit: format (HTML image source)
const HTML_IMAGE_RE = /<img\b[^>]*\bsrc=["']([^"']+)["']/gi;

function isSafeFileName(name: string): boolean {
  return !!name && basename(name) === name && !name.includes("\\") && !name.includes("..");
}

function isImageFileName(name: string): boolean {
  return isInlineRenderableAttachment(inferOutboundAttachmentMimeType(name));
}

/** Adds image sizes to history entries and indexes sizes for local images embedded in text. */
export async function enrichSessionImageDimensions(
  copilotHome: string,
  sessionId: string,
  messages: TransformedEntry[],
): Promise<Record<string, ImageDimensions> | undefined> {
  const imageDimensions: Record<string, ImageDimensions> = {};
  const queuedUrls = new Set<string>();
  const lookups = new Map<string, Promise<ImageDimensions | undefined>>();
  const jobs: Promise<void>[] = [];

  function parseLocalUrl(rawUrl: string) {
    try {
      const parsed = parseSessionImageUrl(rawUrl);
      return parsed?.sessionId === sessionId ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  async function readForRoute(kind: SessionImageUrlKind, segment: string): Promise<ImageDimensions | undefined> {
    try {
      const file = kind === "visuals"
        ? resolveVisualArtifactForOwner(copilotHome, sessionVisualOwner(sessionId), segment)
        : kind === "attachments"
          ? resolveOutboundAttachment(copilotHome, sessionId, segment)
          : kind === "files"
            ? resolveSessionUploadedFile(copilotHome, sessionId, segment)
            : resolveSessionGeneratedImage(copilotHome, sessionId, segment);
      return file.ok ? readImageDimensionsFromFile(file.value.filePath) : undefined;
    } catch {
      return undefined;
    }
  }

  function queue(kind: SessionImageUrlKind, segment: string, apply: (dims: ImageDimensions) => void): boolean {
    if (kind === "visuals" ? !isCanonicalArtifactId(segment) : !isSafeFileName(segment)) return false;
    // The session is fixed; kind and decoded segment identify its canonical route.
    const key = `${kind}/${segment}`;
    let pending = lookups.get(key);
    if (!pending) {
      if (lookups.size >= MAX_ENRICH_LOOKUPS) return false;
      pending = readForRoute(kind, segment);
      lookups.set(key, pending);
    }
    jobs.push(pending.then((dims) => {
      if (dims) apply(dims);
    }));
    return true;
  }

  function queueTextUrl(rawUrl: string, attachmentOnly = false): void {
    const parsed = parseLocalUrl(rawUrl);
    if (!parsed) return;
    const { kind, segment, canonicalUrl } = parsed;
    if (attachmentOnly && kind !== "attachments") return;
    if ((kind === "attachments" || kind === "files") && !isImageFileName(segment)) return;
    if (queuedUrls.has(canonicalUrl)) return;
    if (queue(kind, segment, (dims) => { imageDimensions[canonicalUrl] = dims; })) {
      queuedUrls.add(canonicalUrl);
    }
  }

  for (const entry of messages) {
    const visual = entry.type === "visual" ? entry.visual : undefined;
    if (visual?.kind === "image" && !isValidImageDimensions(visual.width, visual.height)) {
      const generated = visual.artifactId.startsWith(GENERATED_ARTIFACT_PREFIX);
      const kind = generated ? "images" : "visuals";
      const segment = generated ? visual.artifactId.slice(GENERATED_ARTIFACT_PREFIX.length) : visual.artifactId;
      const parsed = parseLocalUrl(visual.url);
      queue(kind, segment, (dims) => {
        visual.width = dims.width;
        visual.height = dims.height;
        if (parsed?.kind === kind && parsed.segment === segment) imageDimensions[parsed.canonicalUrl] = dims;
      });
    }

    if (entry.type === "message" && Array.isArray(entry.attachments)) {
      for (const att of entry.attachments) {
        const name = att.displayName;
        if (!name || isValidImageDimensions(att.width, att.height)) continue;
        if (att.type === "blob" ? !att.mimeType.startsWith("image/") : !isImageFileName(name)) continue;
        queue("files", name, (dims) => {
          att.width = dims.width;
          att.height = dims.height;
        });
      }
    }

    if ((entry.type === "message" || entry.type === "completion") && typeof entry.content === "string") {
      for (const [, url] of entry.content.matchAll(MARKDOWN_IMAGE_RE)) queueTextUrl(url);
      for (const [, url] of entry.content.matchAll(MARKDOWN_LINK_RE)) queueTextUrl(url, true);
      for (const [, url] of entry.content.matchAll(HTML_IMAGE_RE)) queueTextUrl(url);
    }
  }

  await Promise.all(jobs);
  return Object.keys(imageDimensions).length > 0 ? imageDimensions : undefined;
}
