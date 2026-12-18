import type { Components } from "react-markdown";
import { parseAdoWorkReferenceUrl } from "../../shared/ado-work-reference";
import { isRecord } from "../../shared/is-record";
import { API_BASE } from "../api";
import { DS, cx } from "../design/tokens";
import { buildInlineImageFromMarkdown, resolveInlineImageUrl } from "../lib/inline-images";
import CodeBlock from "./CodeBlock";
import ChatDocLink from "./ChatDocLink";
import ChatWorkReferencePreview from "./ChatWorkReferencePreview";
import { BridgeReferenceCard, BridgeReferenceChip, parseChatBridgeLink } from "./BridgeReference";
import { ImageTabCorner, openFile, parseOutboundAttachmentLink, showImages } from "./ChatAttachments";
import ChatImage from "./ChatImage";
import { OutboundAttachment } from "./FilePreview";
import { filePreviewKind, isVectorImage, type PreviewFile } from "./file-preview";
import { InlineImageFigure, InlineImageGallery, useResponseImageGallery } from "./InlineImageMedia";

function extractNodeText(node: unknown): string {
  if (!isRecord(node)) return "";
  if (node.type === "text" && typeof node.value === "string") return node.value;
  if (!Array.isArray(node.children)) return "";
  return node.children.map(extractNodeText).join("");
}

function standaloneLink(node: unknown): { url: string; label: string } | null {
  if (!isRecord(node) || !Array.isArray(node.children) || node.children.length !== 1) return null;
  const link = node.children[0];
  if (!isRecord(link) || link.type !== "element" || link.tagName !== "a") return null;
  const properties = link.properties;
  if (!isRecord(properties) || typeof properties.href !== "string") return null;
  return { url: properties.href, label: extractNodeText(link) };
}

interface ParagraphImageSpec {
  src: string;
  alt?: string;
  title?: string;
}

/** A paragraph containing only images (or image attachment links) promotes to figure/gallery. */
function imageParagraph(node: unknown): ParagraphImageSpec[] | null {
  if (!isRecord(node) || !Array.isArray(node.children)) return null;
  const images: ParagraphImageSpec[] = [];
  for (const child of node.children) {
    if (!isRecord(child)) return null;
    if (child.type === "text" && typeof child.value === "string" && !/[\p{L}\p{N}]/u.test(child.value)) continue;
    if (child.type !== "element") return null;
    if (child.tagName === "br") continue;
    const properties = isRecord(child.properties) ? child.properties : null;
    if (child.tagName === "img" && properties && typeof properties.src === "string" && properties.src) {
      images.push({
        src: properties.src,
        ...(typeof properties.alt === "string" && properties.alt ? { alt: properties.alt } : {}),
        ...(typeof properties.title === "string" && properties.title ? { title: properties.title } : {}),
      });
      continue;
    }
    if (child.tagName === "a" && properties && typeof properties.href === "string") {
      const file = parseOutboundAttachmentLink(properties.href);
      if (file && filePreviewKind(file.name) === "image") {
        const label = extractNodeText(child).trim();
        images.push({
          src: file.url,
          alt: label || file.name,
          ...(typeof properties.title === "string" && properties.title ? { title: properties.title } : {}),
        });
        continue;
      }
    }
    return null;
  }
  return images.length > 0 ? images : null;
}

/** A paragraph containing only sent-file links becomes their cards. */
function attachmentParagraph(node: unknown): PreviewFile[] | null {
  if (!isRecord(node) || !Array.isArray(node.children)) return null;
  const files: PreviewFile[] = [];
  for (const child of node.children) {
    if (!isRecord(child)) return null;
    if (child.type === "text" && typeof child.value === "string" && !/[\p{L}\p{N}]/u.test(child.value)) continue;
    if (child.type !== "element") return null;
    if (child.tagName === "br") continue;
    const href = child.tagName === "a" && isRecord(child.properties) ? child.properties.href : null;
    const file = typeof href === "string" ? parseOutboundAttachmentLink(href) : null;
    if (!file) return null;
    files.push({ ...file, url: resolveInlineImageUrl(file.url, API_BASE) });
  }
  return files.length > 0 ? files : null;
}

function meaningfulLabel(label: string, url: string): string | undefined {
  const trimmed = label.trim();
  return trimmed && trimmed !== url.trim() ? trimmed : undefined;
}

const ChatMarkdownParagraph: NonNullable<Components["p"]> = ({ node, children, ...props }) => {
  const gallery = useResponseImageGallery();
  const images = imageParagraph(node);
  if (images) {
    const items = images.map((img) => buildInlineImageFromMarkdown(img, API_BASE, gallery?.visualsByCanonicalUrl));
    if (items.length === 1) return <InlineImageFigure item={items[0]!} />;
    return <InlineImageGallery items={items} />;
  }
  const link = standaloneLink(node);
  const workReference = link ? parseAdoWorkReferenceUrl(link.url) : null;
  if (link && workReference) return <ChatWorkReferencePreview {...link} reference={workReference} />;
  const files = attachmentParagraph(node);
  if (files) return <>{files.map((file, index) => <OutboundAttachment key={`${file.url}-${index}`} {...file} />)}</>;
  if (link?.url.startsWith("wiki:")) return <ChatDocLink target={link.url.slice(5)} label={link.label} card />;
  const bridgeTarget = link ? parseChatBridgeLink(link.url) : null;
  if (link && bridgeTarget) return <BridgeReferenceCard target={bridgeTarget} label={meaningfulLabel(link.label, link.url)} />;
  return <p {...props}>{children}</p>;
};

const ChatMarkdownLink: NonNullable<Components["a"]> = ({ node, children, href, ...props }) => {
  if (href?.startsWith("wiki:")) return <ChatDocLink target={href.slice(5)} label={extractNodeText(node)} />;
  const bridgeTarget = parseChatBridgeLink(href);
  if (bridgeTarget) return <BridgeReferenceChip target={bridgeTarget} label={meaningfulLabel(extractNodeText(node), href ?? "")} />;
  const parsedFile = parseOutboundAttachmentLink(href);
  const file = parsedFile ? { ...parsedFile, url: resolveInlineImageUrl(parsedFile.url, API_BASE) } : null;
  if (file && filePreviewKind(file.name)) {
    return (
      <button type="button" onClick={() => openFile(file)} className={cx("text-left text-accent hover:underline", DS.focus)} title={`Open ${file.name}`}>
        {extractNodeText(node) === `Download ${file.name}` ? file.name : children}
      </button>
    );
  }
  return <a href={file ? file.url : href} {...(file ? { download: file.name } : {})} {...props}>{children}</a>;
};

const ChatMarkdownImage: NonNullable<Components["img"]> = ({ node: _node, src, alt, title }) => {
  const gallery = useResponseImageGallery();
  if (typeof src !== "string" || !src) return null;
  const item = buildInlineImageFromMarkdown({ src, alt, title }, API_BASE, gallery?.visualsByCanonicalUrl);
  const matchKey = item.canonicalUrl ?? item.src;
  return (
    <span className="not-prose group relative my-1 inline-block w-fit max-w-full align-middle">
      <ChatImage
        asSpan
        src={item.src}
        alt={item.alt}
        name={item.title}
        title={item.caption ?? item.title}
        width={item.width}
        height={item.height}
        maxHeightPx={384}
        fallbackWidthPx={448}
        isVector={isVectorImage(item.src)}
        referrerPolicy={item.external ? "no-referrer" : undefined}
        externalHref={item.external ? item.src : undefined}
        onOpen={(element) => {
          if (gallery) gallery.openImage(item, element, [item], 0);
          else showImages([{
            src: item.src,
            name: item.title,
            fileName: item.downloadName,
            downloadUrl: item.downloadUrl,
            alt: item.alt,
            ...(item.caption ? { caption: item.caption } : {}),
            element,
          }], 0);
        }}
        imgRef={(element) => gallery?.registerThumb(element, matchKey, false)}
      />
      <ImageTabCorner src={item.src} name={item.title} />
    </span>
  );
};

export const MESSAGE_MARKDOWN_COMPONENTS: Components = {
  pre: CodeBlock,
  p: ChatMarkdownParagraph,
  a: ChatMarkdownLink,
  img: ChatMarkdownImage,
};
