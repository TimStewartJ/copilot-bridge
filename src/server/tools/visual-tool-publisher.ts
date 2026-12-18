import { homedir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "../app-context.js";
import { inferOutboundAttachmentMimeType } from "../outbound-attachments.js";
import { escapeAttachmentMarkdownText, resolvePublishableAttachmentSourcePath } from "../session-formatting.js";
import { parseSessionImageUrl } from "../../shared/image-url.js";
import { err, ok, type Result } from "../tool-results.js";
import {
  publishMermaidArtifact,
  publishVegaLiteArtifact,
  publishVisualArtifact,
  type PublishedVisualArtifact,
  type VisualArtifactOwner,
} from "../visual-artifacts.js";
import { BRIDGE_TOOLS_REPO_ROOT, getAttachmentApiBasePath } from "./helpers.js";

export const VISUAL_KIND_SCHEMA = {
  type: "string" as const,
  enum: ["image", "mermaid", "vega-lite"],
};

export const VISUAL_CONTENT_TYPE_SCHEMA = {
  anyOf: [{ type: "string" as const }, { type: "object" as const }],
};

export interface VisualPublishArgs {
  kind?: unknown;
  title?: unknown;
  path?: unknown;
  content?: unknown;
  mimeType?: unknown;
  displayName?: unknown;
  caption?: unknown;
  altText?: unknown;
}

export function visualPublishedToolResult(artifact: PublishedVisualArtifact) {
  const stripped = stripVisualSource(artifact);
  if (artifact.kind === "image") {
    const canonicalUrl = parseSessionImageUrl(artifact.url)?.canonicalUrl ?? artifact.url;
    const label = escapeAttachmentMarkdownText(artifact.title || artifact.displayName || "Image");
    const markdown = `![${label}](${canonicalUrl})`;
    return {
      __kind: "visual.published",
      success: true,
      ...stripped,
      markdown,
      content: `Image "${artifact.title}" ready. Embed it inline in your final response where you discuss it (put multiple images in one paragraph for a side-by-side grid): ${markdown} — otherwise it attaches to your reply automatically.`,
    };
  }
  const noun = artifact.kind === "mermaid" ? "Mermaid diagram" : "Vega-Lite chart";
  return {
    __kind: "visual.published",
    success: true,
    ...stripped,
    content: `${noun} "${artifact.title}" published as a visual card in the chat; state the takeaway without re-listing what the card already shows unless asked.`,
  };
}

export function emitVisualPublished(ctx: AppContext, sessionId: string | undefined, artifact: PublishedVisualArtifact): void {
  if (!sessionId) return;
  ctx.eventBusRegistry.getBus(sessionId)?.emit({
    type: "visual_published",
    ...stripVisualSource(artifact),
    timestamp: new Date().toISOString(),
    ...(artifact.source ? { source: artifact.source } : {}),
  });
}

export async function publishVisualFromToolArgs(
  ctx: AppContext,
  args: VisualPublishArgs,
  owner: VisualArtifactOwner,
  defaultTitle?: string,
): Promise<Result<PublishedVisualArtifact>> {
  if (args.kind !== "image" && args.kind !== "mermaid" && args.kind !== "vega-lite") {
    return err("kind must be \"image\", \"mermaid\", or \"vega-lite\"");
  }

  const copilotHome = ctx.copilotHome ?? join(homedir(), ".copilot");
  const title = typeof args.title === "string" && args.title.trim() ? args.title : (defaultTitle ?? "");
  const apiBasePath = getAttachmentApiBasePath(ctx);
  const common = {
    copilotHome,
    owner,
    title,
    ...(typeof args.displayName === "string" ? { displayName: args.displayName } : {}),
    ...(typeof args.caption === "string" ? { caption: args.caption } : {}),
    apiBasePath,
  };

  if (args.kind === "mermaid") {
    return publishMermaidArtifact({
      ...common,
      source: typeof args.content === "string" ? args.content : "",
    });
  }

  if (args.kind === "vega-lite") {
    return publishVegaLiteArtifact({
      ...common,
      spec: typeof args.content === "string"
        ? args.content
        : (args.content !== null && typeof args.content === "object" ? args.content : ""),
    });
  }

  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  const content = typeof args.content === "string" ? args.content : undefined;
  let mimeType = typeof args.mimeType === "string" ? args.mimeType.trim() : "";
  if (!mimeType && rawPath) {
    mimeType = inferOutboundAttachmentMimeType(rawPath);
  }
  if (!mimeType) mimeType = "image/png";

  return publishVisualArtifact({
    ...common,
    kind: "image",
    mimeType,
    ...(rawPath ? { sourcePath: resolvePublishableAttachmentSourcePath(rawPath, BRIDGE_TOOLS_REPO_ROOT) } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(typeof args.altText === "string" ? { altText: args.altText } : {}),
  });
}

export function stripVisualSource(artifact: PublishedVisualArtifact): Omit<PublishedVisualArtifact, "source" | "metaUrl"> {
  return {
    artifactId: artifact.artifactId,
    kind: artifact.kind,
    title: artifact.title,
    displayName: artifact.displayName,
    mimeType: artifact.mimeType,
    size: artifact.size,
    ...(artifact.width !== undefined && artifact.height !== undefined
      ? { width: artifact.width, height: artifact.height }
      : {}),
    url: artifact.url,
    downloadUrl: artifact.downloadUrl,
    ...(artifact.caption ? { caption: artifact.caption } : {}),
    ...(artifact.altText ? { altText: artifact.altText } : {}),
  };
}
