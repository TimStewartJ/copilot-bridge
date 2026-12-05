import { useRef, useState, type ComponentType } from "react";
import {
  Download,
  ExternalLink,
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Loader2,
  Maximize2,
  X,
} from "lucide-react";
import { API_BASE, type Attachment } from "../api";
import { DS, cx } from "../design/tokens";
import { Switch } from "../design/primitives";
import { fileExtension, filePreviewKind, fileTabUrl, imageTabUrl, isVectorImage, showFile, type PreviewFile } from "./file-preview";
import type { ViewerImage } from "./image-viewer";


type IconComponent = ComponentType<{ size?: number; className?: string; "aria-hidden"?: boolean }>;

interface FileDescription {
  Icon: IconComponent;
  /** A short word for the kind of file: "PDF", "CSV", "Image". */
  kind: string;
}

const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "cs", "java", "go", "rs", "rb", "php", "c", "h", "cpp",
  "hpp", "swift", "kt", "sh", "ps1", "psm1", "bat", "cmd", "sql", "html", "htm", "css", "scss", "vue",
]);
const DATA_EXTENSIONS = new Set(["json", "jsonl", "yaml", "yml", "xml", "toml", "ini"]);
const SHEET_EXTENSIONS = new Set(["csv", "tsv", "xls", "xlsx", "ods"]);
const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "gz", "tgz", "7z", "rar", "cab"]);
const TEXT_EXTENSIONS = new Set(["txt", "md", "log", "rtf", "doc", "docx", "pdf", "pptx", "ppt"]);

export function isImageFileName(name: string): boolean {
  return filePreviewKind(name) === "image";
}

export function describeFile(name: string, mimeType?: string): FileDescription {
  const ext = fileExtension(name);
  const mime = (mimeType ?? "").toLowerCase();
  const kind = ext ? ext.toUpperCase() : "File";
  if (mime.startsWith("image/") || isImageFileName(name)) return { Icon: FileImage, kind: ext ? kind : "Image" };
  if (mime.startsWith("audio/")) return { Icon: FileAudio, kind: ext ? kind : "Audio" };
  if (mime.startsWith("video/")) return { Icon: FileVideo, kind: ext ? kind : "Video" };
  if (SHEET_EXTENSIONS.has(ext)) return { Icon: FileSpreadsheet, kind };
  if (DATA_EXTENSIONS.has(ext) || mime === "application/json") return { Icon: FileJson, kind };
  if (CODE_EXTENSIONS.has(ext)) return { Icon: FileCode2, kind };
  if (ARCHIVE_EXTENSIONS.has(ext)) return { Icon: FileArchive, kind };
  if (TEXT_EXTENSIONS.has(ext) || mime.startsWith("text/") || mime === "application/pdf") return { Icon: FileText, kind };
  return { Icon: FileIcon, kind };
}

export function formatFileSize(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Decoded size of base64 content, so a pasted file can say how big it is. */
export function base64ByteLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function attachmentName(att: Attachment): string {
  if (att.displayName) return att.displayName;
  if (att.type === "file") return att.path.split(/[\\/]/).pop() || "file";
  return "file";
}

/** Where the server keeps a file attached to a prompt in this session. */
export function sessionFileUrl(sessionId: string, fileName: string): string {
  return `${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileName)}`;
}

/** True when a recorded file path is a direct child of the session's files/ folder. */
function isSessionUpload(path: string, sessionId: string): boolean {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const n = parts.length;
  return n >= 4
    && parts[n - 2] === "files"
    && parts[n - 3].toLowerCase() === sessionId.toLowerCase()
    && parts[n - 4] === "session-state";
}

/** An image attachment's URL; history has no bytes, so it uses the upload's copy in the session. */
export function attachmentImageSrc(att: Attachment, sessionId?: string): string | null {
  if (att.type === "blob" && att.mimeType.startsWith("image/")) {
    if (att.data) return `data:${att.mimeType};base64,${att.data}`;
    if (sessionId && att.displayName) return sessionFileUrl(sessionId, att.displayName);
    return null;
  }
  if (att.type === "uploaded" && att.previewUrl) return att.previewUrl;
  // A message kept by the server names its files as saved in the session.
  if (att.type === "uploaded" && sessionId && att.mimeType.startsWith("image/")) {
    return sessionFileUrl(sessionId, att.displayName);
  }
  if (att.type === "file" && sessionId && isImageFileName(att.path) && isSessionUpload(att.path, sessionId)) {
    return sessionFileUrl(sessionId, attachmentName(att));
  }
  return null;
}

/** Where a sent file can be read from, when the server still has it. */
function attachmentFileUrl(att: Attachment, sessionId?: string): string | undefined {
  if (sessionId && att.type === "uploaded" && !att.previewUrl) return sessionFileUrl(sessionId, att.displayName);
  if (!sessionId || att.type !== "file" || !isSessionUpload(att.path, sessionId)) return undefined;
  return sessionFileUrl(sessionId, att.path.split(/[\\/]/).pop() ?? attachmentName(att));
}

function attachmentMeta(att: Attachment): { mimeType?: string; size?: number } {
  if (att.type === "blob") return { mimeType: att.mimeType, size: att.data ? base64ByteLength(att.data) : undefined };
  if (att.type === "uploaded") return { mimeType: att.mimeType, size: att.size };
  return {};
}

/** Small round control in the corner of a tile. Shown on hover, focus, and always on touch. */
export const TILE_CORNER_BUTTON = cx(
  "absolute -right-1.5 -top-1.5 z-10 flex h-6 w-6 items-center justify-center rounded-full border border-surface-edge bg-surface-overlay text-text-secondary transition-opacity hover:text-text-primary",
  "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
  DS.surface.lift,
  DS.focus,
);

/** Opens a file in a browser tab of its own. */
function NewTabLink({ href, name, size = 14, className }: { href: string; name: string; size?: number; className: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" title="Open in new tab" aria-label={`Open ${name} in a new tab`} className={className}>
      <ExternalLink size={size} aria-hidden />
    </a>
  );
}

/** A tile's open-in-new-tab corner; phones (no hover, tight tiles) use the viewer's bar instead. */
export function ImageTabCorner({ src, name }: { src: string; name: string }) {
  const href = imageTabUrl(src);
  if (!href) return null;
  return <NewTabLink href={href} name={name} size={12} className={cx(TILE_CORNER_BUTTON, "[@media(hover:none)]:hidden")} />;
}

interface FileCardProps {
  name: string;
  mimeType?: string;
  size?: number;
  /** When set, the card downloads the file. */
  href?: string;
  /** When set, the card opens the file instead, and downloading is left to the viewer. */
  onOpen?: () => void;
  /** When set, the card also offers the file in a new tab. */
  tabUrl?: string;
  /** The shorter card used in the composer tray, where it sits beside 56px thumbnails. */
  compact?: boolean;
}

/** A file as one object: its kind as an icon, its name, and what it is. */
export function FileCard({ name, mimeType, size, href, onOpen, tabUrl, compact = false }: FileCardProps) {
  const { Icon, kind } = describeFile(name, mimeType);
  const meta = [kind, formatFileSize(size)].filter(Boolean).join(" · ");
  const ActionIcon = onOpen ? Maximize2 : Download;
  const body = (
    <>
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface-selected text-text-secondary">
        <Icon size={18} aria-hidden />
      </span>
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-[13px] font-medium leading-5 text-text-primary">{name}</span>
        <span className="block truncate text-xs leading-4 text-text-faint">{meta}</span>
      </span>
      {tabUrl && (
        <NewTabLink
          href={tabUrl}
          name={name}
          size={15}
          className={cx("relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-faint transition-colors hover:text-text-primary", DS.focus)}
        />
      )}
      {(href || onOpen) && (
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-faint transition-colors group-hover/file:text-text-primary">
          <ActionIcon size={15} aria-hidden />
        </span>
      )}
    </>
  );
  const frame = cx(
    "group/file flex max-w-full min-w-0 items-center gap-3 rounded-xl border border-surface-edge bg-surface-group p-2 pr-2.5",
    compact ? "h-14 w-60" : "w-72",
  );
  if (onOpen) {
    // A link cannot sit in a button, so the open button covers the card with the link above it.
    return (
      <div className={cx(frame, "relative transition-colors hover:bg-surface-selected")}>
        {body}
        <button
          type="button"
          onClick={onOpen}
          className={cx("absolute inset-0 rounded-xl focus-visible:ring-inset", DS.focus)}
          aria-label={`Open ${name}`}
          title={`Open ${name}`}
        />
      </div>
    );
  }
  if (href) {
    return (
      <a
        href={href}
        download={name}
        className={cx(frame, "transition-colors hover:bg-surface-selected", DS.focus)}
        aria-label={`Download ${name}`}
        title={`Download ${name}`}
      >
        {body}
      </a>
    );
  }
  return (
    <div className={cx(frame, "relative")} title={name}>
      {body}
    </div>
  );
}

interface PreviewCaptionProps {
  Icon: IconComponent;
  title: string;
  /** What it is, in a few quiet words: "PDF", "Chart · 12 KB". */
  meta: string;
  note?: string;
  /** Opens it full screen; left out when no larger view helps, such as an audio player. */
  onExpand?: () => void;
  /** Where a new tab shows it; left out when a tab cannot, such as a diagram's source. */
  tabUrl?: string;
  downloadUrl: string;
  downloadName: string;
  className?: string;
}

/** The line under a chat file or visual, holding its actions so the frame shows only content. */
export function PreviewCaption({ Icon, title, meta, note, onExpand, tabUrl, downloadUrl, downloadName, className }: PreviewCaptionProps) {
  const actionClass = cx(DS.button.base, DS.button.icon.sm, DS.button.variant.ghost);
  return (
    <figcaption className={cx("flex min-w-0 items-start gap-2 px-0.5", className)}>
      <Icon size={14} className="mt-[3px] shrink-0 text-text-faint" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium leading-5 text-text-primary" title={title}>{title}</div>
        <div className="truncate text-xs tabular-nums leading-4 text-text-faint">{meta}</div>
        {note && <p className="mt-1 text-[13px] leading-relaxed text-text-secondary">{note}</p>}
      </div>
      <div className="-my-1 flex shrink-0 items-center">
        {onExpand && (
          <button type="button" onClick={onExpand} title="Expand" className={actionClass} aria-label={`View full size: ${title}`}>
            <Maximize2 size={14} aria-hidden />
          </button>
        )}
        {tabUrl && <NewTabLink href={tabUrl} name={title} className={actionClass} />}
        <a
          href={downloadUrl}
          download={downloadName}
          title={`Download ${downloadName}`}
          className={actionClass}
          aria-label={`Download ${downloadName}`}
        >
          <Download size={14} aria-hidden />
        </a>
      </div>
    </figcaption>
  );
}

export interface GalleryImage {
  src: string;
  name: string;
  /** Where Download points; the image's own source when omitted. */
  downloadUrl?: string;
  alt?: string;
}

/** Opens a file full screen: images in the image viewer, anything else in the file viewer. */
export function openFile(file: PreviewFile): void {
  if (filePreviewKind(file.name) === "image") showImages([{ src: file.url, name: file.name }], 0);
  else showFile(file);
}

/** Open images full screen. The viewer is loaded on first use. */
export function showImages(images: ViewerImage[], index: number): void {
  void import("./image-viewer")
    .then(({ openImageViewer }) => openImageViewer(images, index))
    .catch((error) => console.error("[image-viewer] failed to open", error));
}

interface ImageGalleryProps {
  images: GalleryImage[];
  /** Which edge the gallery hugs: a prompt sits on the right, a reply on the left. */
  align?: "start" | "end";
}

/** One image at a readable size, several as square tiles; each opens full screen from its thumb. */
export function ImageGallery({ images, align = "start" }: ImageGalleryProps) {
  const thumbRefs = useRef<Array<HTMLImageElement | null>>([]);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const shown = images.filter((image) => !failed.has(image.src));
  const missing = images.filter((image) => failed.has(image.src));
  if (images.length === 0) return null;
  const single = shown.length === 1;
  const open = (index: number) => {
    showImages(
      shown.map((image, i) => ({ ...image, element: thumbRefs.current[i], cropped: !single })),
      index,
    );
  };
  const markFailed = (src: string) => setFailed((current) => new Set(current).add(src));
  return (
    <>
    {shown.length > 0 && (
    <div
      className={cx(
        single ? "flex" : "grid gap-1.5",
        !single && (shown.length === 2 || shown.length === 4 ? "grid-cols-2" : "grid-cols-3"),
        align === "end" ? "justify-end self-end" : "justify-start self-start",
      )}
    >
      {shown.map((image, index) => (
        <div key={`${image.src.slice(0, 64)}-${index}`} className={cx("group relative min-w-0", single && "max-w-[22rem]")}>
          <button
            type="button"
            onClick={() => open(index)}
            className={cx(
              "block max-w-full cursor-zoom-in overflow-hidden rounded-2xl border border-surface-edge bg-surface-inset transition-opacity hover:opacity-90",
              DS.focus,
            )}
            aria-label={`Open image ${image.name}`}
            title={image.name}
          >
            <img
              ref={(element) => { thumbRefs.current[index] = element; }}
              src={image.src}
              alt={image.alt ?? image.name}
              loading="lazy"
              onError={() => markFailed(image.src)}
              className={cx(
                "block",
                !single && "h-28 w-28 object-cover sm:h-32 sm:w-32",
                single && "max-h-80 object-contain",
                single && (isVectorImage(image.src) ? "w-72 max-w-full" : "w-auto max-w-full"),
                isVectorImage(image.src) && "bg-white",
              )}
            />
          </button>
          <ImageTabCorner src={image.src} name={image.name} />
        </div>
      ))}
    </div>
    )}
    {missing.map((image) => (
      <FileCard key={`missing-${image.src.slice(0, 64)}`} name={image.name} mimeType="image/*" />
    ))}
    </>
  );
}

/** Attachments on a sent prompt: images as a gallery, other files as cards, both above the text. */
export function MessageAttachments({
  attachments,
  align = "end",
  sessionId,
}: {
  attachments: Attachment[];
  align?: "start" | "end";
  /** Lets history images and files load from the session's copy on the server. */
  sessionId?: string;
}) {
  const images: GalleryImage[] = [];
  const files: Attachment[] = [];
  for (const att of attachments) {
    const src = attachmentImageSrc(att, sessionId);
    if (src) images.push({ src, name: attachmentName(att) });
    else files.push(att);
  }
  return (
    <div className={cx("flex min-w-0 flex-col gap-1.5", align === "end" ? "items-end" : "items-start")}>
      <ImageGallery images={images} align={align} />
      {files.length > 0 && (
        <div className={cx("flex max-w-full flex-wrap gap-1.5", align === "end" ? "justify-end" : "justify-start")}>
          {files.map((att, index) => {
            const name = attachmentName(att);
            const url = attachmentFileUrl(att, sessionId);
            return (
              <FileCard
                key={`${name}-${index}`}
                name={name}
                href={url}
                onOpen={url && filePreviewKind(name) ? () => openFile({ url, name }) : undefined}
                tabUrl={(url && fileTabUrl({ url, name })) || undefined}
                {...attachmentMeta(att)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface ComposerImageQualityState {
  /** True when sending full-resolution originals rather than compressed copies. */
  useOriginal: boolean;
  /** Current total size of the images that can switch between compressed and original. */
  currentBytes: number;
  /** Total size of those images before compression. */
  originalBytes: number;
  /** Disabled while switching or when an original exceeds the per-file upload limit. */
  disabled?: boolean;
  /** Short reason shown when originals cannot be sent. */
  disabledReason?: string;
  onToggle: (useOriginal: boolean) => void;
}

interface ComposerAttachmentTrayProps {
  attachments: Attachment[];
  uploadingCount: number;
  /** Omitted while the attachments cannot be changed, such as during a voice recording. */
  onRemove?: (index: number) => void;
  /** Shown when attached images were compressed and can optionally switch to original quality. */
  imageQuality?: ComposerImageQualityState;
}

/** What is about to be sent, inside the composer: thumbnails for images, cards for files. */
export function ComposerAttachmentTray({ attachments, uploadingCount, onRemove, imageQuality }: ComposerAttachmentTrayProps) {
  if (attachments.length === 0 && uploadingCount === 0) return null;
  const currentLabel = imageQuality ? formatFileSize(imageQuality.currentBytes) : null;
  const originalLabel = imageQuality ? formatFileSize(imageQuality.originalBytes) : null;
  const sizeSummary = imageQuality
    ? imageQuality.disabledReason
      ? `${currentLabel ?? ""} · ${imageQuality.disabledReason}`
      : imageQuality.useOriginal
        ? originalLabel ?? currentLabel
        : currentLabel && originalLabel && imageQuality.originalBytes > imageQuality.currentBytes
          ? `${currentLabel} · was ${originalLabel}`
          : currentLabel
    : null;
  return (
    <div className="flex flex-col gap-1.5 px-3 pb-1 pt-3" aria-label="Attachments">
      <div className="flex flex-wrap gap-2">
        {attachments.map((att, index) => {
          const name = attachmentName(att);
          const src = attachmentImageSrc(att);
          const removeButton = onRemove && (
            <button
              type="button"
              onClick={() => onRemove(index)}
              className={TILE_CORNER_BUTTON}
              aria-label={`Remove attachment ${name}`}
              title={`Remove ${name}`}
            >
              <X size={12} strokeWidth={2.5} aria-hidden />
            </button>
          );
          return (
            <div key={`${name}-${index}`} className="group relative">
              {src ? (
                <img
                  src={src}
                  alt={name}
                  title={name}
                  className="block h-14 w-14 rounded-xl border border-surface-edge bg-surface-inset object-cover"
                />
              ) : (
                <FileCard name={name} {...attachmentMeta(att)} compact />
              )}
              {removeButton}
            </div>
          );
        })}
        {Array.from({ length: uploadingCount }, (_, index) => (
          <div
            key={`uploading-${index}`}
            className="flex h-14 w-14 items-center justify-center rounded-xl border border-surface-edge bg-surface-inset text-text-faint"
            role="status"
            aria-label="Uploading attachment"
          >
            <Loader2 size={18} className="animate-spin motion-reduce:animate-none" aria-hidden />
          </div>
        ))}
      </div>
      {imageQuality && (
        <div className="flex w-full items-center justify-between gap-2 pt-0.5">
          <span className="min-w-0 truncate text-xs tabular-nums text-text-faint">{sizeSummary}</span>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-xs text-text-secondary">Original</span>
            <Switch
              checked={imageQuality.useOriginal}
              disabled={imageQuality.disabled}
              aria-label="Send original image quality"
              title={imageQuality.disabledReason ?? "Send uncompressed original images"}
              onChange={(event) => imageQuality.onToggle(event.target.checked)}
            />
          </div>
        </div>
      )}
    </div>
  );
}

const OUTBOUND_ATTACHMENT_PATH_RE = /\/api\/sessions\/[a-f0-9-]{36}\/attachments\/([^/?#]+)$/i;

/** A file the agent handed back with send_attachment, recognised from the link it wrote. */
export function parseOutboundAttachmentLink(href: string | null | undefined): { url: string; name: string } | null {
  if (!href) return null;
  let pathname: string;
  try {
    const base = typeof window === "undefined" ? "http://localhost" : window.location?.origin ?? "http://localhost";
    const parsed = new URL(href, base);
    if (typeof window !== "undefined" && window.location?.origin && parsed.origin !== window.location.origin) return null;
    pathname = parsed.pathname;
  } catch {
    return null;
  }
  const match = OUTBOUND_ATTACHMENT_PATH_RE.exec(pathname);
  if (!match) return null;
  let name: string;
  try {
    name = decodeURIComponent(match[1]);
  } catch {
    name = match[1];
  }
  return { url: href, name };
}
