import { useMemo, useRef, useState } from "react";
import { ArrowLeft, CircleAlert, Download, ExternalLink, Paperclip, RefreshCw } from "lucide-react";
import {
  API_BASE,
  type SessionAttachmentItem,
  type SessionAttachmentsResponse,
  type VisualArtifact,
} from "../api";
import { timeAgo } from "../time";
import { DS, cx } from "../design/tokens";
import { Button, EmptyHint, IconButton, Notice, Section, SegmentedControl } from "../design/primitives";
import { describeFile, formatFileSize, showImages } from "./ChatAttachments";
import { filePreviewKind, fileTabUrl, imageTabUrl, isVectorImage, showFile } from "./file-preview";
import { describeVisualKind, withAppBase } from "./visualDisplay";
import VisualArtifactModal from "./VisualArtifactModal";
import { LoadingSkeletonRegion, Skeleton, SkeletonText } from "./shared/Skeleton";

type OriginFilter = "all" | "assistant" | "user";

interface ChatAttachmentsViewProps {
  data?: SessionAttachmentsResponse;
  loading: boolean;
  fetching: boolean;
  error?: string | null;
  onRefresh: () => void;
  onClose: () => void;
}

function isVisualOrImageItem(item: SessionAttachmentItem): boolean {
  return item.kind === "image" || item.source === "visual";
}

function toVisualArtifact(item: SessionAttachmentItem): VisualArtifact {
  return {
    artifactId: item.artifactId ?? item.id,
    kind: item.visualKind ?? "image",
    title: item.title,
    displayName: item.name,
    mimeType: item.mimeType,
    size: item.size,
    url: item.url,
    downloadUrl: item.downloadUrl,
    ...(item.caption ? { caption: item.caption } : {}),
    ...(item.altText ? { altText: item.altText } : {}),
  };
}

function originLabel(item: SessionAttachmentItem): string {
  return item.origin === "user" ? "You" : "Assistant";
}

/** Full-height view of every file, image and visual shared in a chat. */
export default function ChatAttachmentsView({
  data,
  loading,
  fetching,
  error,
  onRefresh,
  onClose,
}: ChatAttachmentsViewProps) {
  const [filter, setFilter] = useState<OriginFilter>("all");
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set());
  const [activeVisual, setActiveVisual] = useState<VisualArtifact | null>(null);
  const thumbRefs = useRef<Map<string, HTMLImageElement | null>>(new Map());

  const items = useMemo(
    () => (data?.items ?? []).map((item) => withAppBase(item, API_BASE)),
    [data?.items],
  );
  const counts = data?.counts ?? { total: items.length, assistant: 0, user: 0 };
  const hasBothOrigins = counts.assistant > 0 && counts.user > 0;
  const activeFilter: OriginFilter = hasBothOrigins ? filter : "all";

  const filteredItems = useMemo(() => {
    if (activeFilter === "all") return items;
    return items.filter((item) => item.origin === activeFilter);
  }, [activeFilter, items]);

  const mediaItems = useMemo(
    () => filteredItems.filter(isVisualOrImageItem),
    [filteredItems],
  );
  const fileItems = useMemo(
    () => filteredItems.filter((item) => !isVisualOrImageItem(item)),
    [filteredItems],
  );
  const imageGalleryItems = useMemo(
    () => mediaItems.filter((item) => item.kind === "image" && !failedImages.has(item.id)),
    [failedImages, mediaItems],
  );

  const openImageGallery = (itemId: string) => {
    const startIndex = imageGalleryItems.findIndex((item) => item.id === itemId);
    if (startIndex < 0) return;
    showImages(
      imageGalleryItems.map((image) => ({
        src: image.url,
        name: image.title,
        fileName: image.name,
        downloadUrl: image.downloadUrl,
        alt: image.altText ?? image.title,
        element: thumbRefs.current.get(image.id),
        cropped: !isVectorImage(image.name),
      })),
      startIndex,
    );
  };

  const openFileItem = (item: SessionAttachmentItem) => {
    showFile({ url: item.url, name: item.name, title: item.title });
  };

  const markImageFailed = (itemId: string) => {
    setFailedImages((current) => {
      if (current.has(itemId)) return current;
      const next = new Set(current);
      next.add(itemId);
      return next;
    });
  };

  const actionButtonClass = cx(DS.button.base, DS.button.icon.sm, DS.button.variant.ghost);
  const showOrigin = hasBothOrigins && activeFilter === "all";

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden" data-attachments-view="true">
      <div className={cx(DS.layout.readingColumn, "flex flex-1 flex-col gap-5 py-4 sm:py-5")}>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="-ml-2"
            icon={<ArrowLeft size={14} aria-hidden="true" />}
            onClick={onClose}
          >
            Back to chat
          </Button>
          <div className="flex min-w-0 items-baseline gap-2">
            <h1 className={DS.text.title}>Attachments</h1>
            {!loading && (
              <span className={DS.text.meta}>
                {counts.total === 1 ? "1 item" : `${counts.total} items`}
              </span>
            )}
          </div>
          <div className={cx("ml-auto", hasBothOrigins && "sm:order-3 sm:ml-0")}>
            <IconButton
              label="Refresh attachments"
              disabled={fetching}
              onClick={onRefresh}
            >
              <RefreshCw size={14} className={fetching ? "animate-spin motion-reduce:animate-none" : undefined} aria-hidden="true" />
            </IconButton>
          </div>
          {hasBothOrigins && (
            <SegmentedControl<OriginFilter>
              ariaLabel="Filter attachments by sender"
              size="sm"
              fullWidth
              className="basis-full sm:order-2 sm:ml-auto sm:w-auto sm:basis-auto"
              value={activeFilter}
              onChange={setFilter}
              options={[
                { value: "all", label: `All (${counts.total})` },
                { value: "assistant", label: `Assistant (${counts.assistant})` },
                { value: "user", label: `You (${counts.user})` },
              ]}
            />
          )}
        </div>

        {error && (
          <Notice tone="danger" icon={<CircleAlert size={14} aria-hidden="true" />} title="Could not load attachments">
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="break-words">{error}</span>
              <Button size="sm" variant="secondary" onClick={onRefresh}>Retry</Button>
            </div>
          </Notice>
        )}

        {loading && items.length === 0 ? (
          <LoadingSkeletonRegion isLoading label="Loading attachments" className="space-y-5">
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
              {Array.from({ length: 4 }, (_, index) => (
                <div key={index} className="space-y-2">
                  <Skeleton height={112} width="100%" />
                  <SkeletonText lines={1} widths={["75%"]} />
                </div>
              ))}
            </div>
            <div className={cx(DS.layout.section, "space-y-3")}>
              <SkeletonText lines={3} widths={["68%", "52%", "60%"]} />
            </div>
          </LoadingSkeletonRegion>
        ) : !error && filteredItems.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12 text-center">
            <Paperclip size={18} className="text-text-faint" aria-hidden="true" />
            <EmptyHint>No attachments in this chat yet.</EmptyHint>
          </div>
        ) : (
          <div className="space-y-6 pb-6">
            {mediaItems.length > 0 && (
              <Section label="Images & visuals" count={mediaItems.length} level="page">
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
                  {mediaItems.map((item) => {
                    const isImage = item.kind === "image";
                    const imageFailed = isImage && failedImages.has(item.id);
                    const vector = isImage && isVectorImage(item.name);
                    const tabUrl = isImage ? imageTabUrl(item.url) : null;
                    const kindInfo = item.source === "visual" && item.visualKind
                      ? describeVisualKind(item.visualKind)
                      : describeFile(item.name, item.mimeType);
                    const meta = [
                      "label" in kindInfo ? kindInfo.label : kindInfo.kind,
                      formatFileSize(item.size),
                      showOrigin ? originLabel(item) : null,
                      timeAgo(item.createdAt),
                    ].filter(Boolean).join(" · ");
                    const KindIcon = kindInfo.Icon;

                    return (
                      <div key={item.id} className="flex min-w-0 flex-col gap-1.5">
                        {isImage && !imageFailed ? (
                          <button
                            type="button"
                            onClick={() => openImageGallery(item.id)}
                            aria-label={`Open image ${item.title}`}
                            title={item.title}
                            className={cx(
                              "group relative block aspect-[4/3] w-full cursor-zoom-in overflow-hidden rounded-xl border border-surface-edge bg-surface-inset transition-opacity hover:opacity-90",
                              vector && "bg-white p-2",
                              DS.focus,
                            )}
                          >
                            <img
                              ref={(element) => {
                                if (element) thumbRefs.current.set(item.id, element);
                                else thumbRefs.current.delete(item.id);
                              }}
                              src={item.url}
                              alt={item.altText ?? item.title}
                              loading="lazy"
                              onError={() => markImageFailed(item.id)}
                              className={cx("h-full w-full", vector ? "object-contain" : "object-cover")}
                            />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              if (item.source === "visual") setActiveVisual(toVisualArtifact(item));
                              else openFileItem(item);
                            }}
                            aria-label={`Open ${item.title}`}
                            title={item.title}
                            className={cx(
                              "flex aspect-[4/3] w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-surface-edge bg-surface-group px-3 text-center transition-colors hover:bg-surface-selected",
                              DS.focus,
                            )}
                          >
                            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-surface-selected text-text-secondary">
                              <KindIcon size={18} aria-hidden />
                            </span>
                            <span className="text-xs font-medium text-text-secondary">
                              {"label" in kindInfo ? kindInfo.label : kindInfo.kind}
                            </span>
                          </button>
                        )}
                        <div className="flex min-w-0 items-start gap-1 px-0.5">
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium leading-4 text-text-primary" title={item.title}>
                              {item.title}
                            </div>
                            <div className="truncate text-[11px] leading-4 tabular-nums text-text-faint" title={meta}>
                              {meta}
                            </div>
                          </div>
                          <div className="-my-1 -mr-1 flex shrink-0 items-center">
                            {tabUrl && (
                              <a
                                href={tabUrl}
                                target="_blank"
                                rel="noreferrer"
                                aria-label={`Open ${item.title} in a new tab`}
                                title="Open in new tab"
                                className={cx(actionButtonClass, "hidden sm:inline-flex")}
                              >
                                <ExternalLink size={13} aria-hidden="true" />
                              </a>
                            )}
                            <a
                              href={item.downloadUrl}
                              download={item.name}
                              aria-label={`Download ${item.name}`}
                              title={`Download ${item.name}`}
                              className={actionButtonClass}
                            >
                              <Download size={13} aria-hidden="true" />
                            </a>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Section>
            )}

            {fileItems.length > 0 && (
              <Section label="Files" count={fileItems.length} level="page" surface>
                <div className={cx(DS.surface.divided, "-mx-1")}>
                  {fileItems.map((item) => {
                    const { Icon, kind } = describeFile(item.name, item.mimeType);
                    const previewable = filePreviewKind(item.name) !== null;
                    const tabUrl = fileTabUrl({ url: item.url, name: item.name });
                    const meta = [
                      kind,
                      formatFileSize(item.size),
                      showOrigin ? originLabel(item) : null,
                      timeAgo(item.createdAt),
                    ].filter(Boolean).join(" · ");

                    const rowLead = (
                      <>
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-selected text-text-secondary">
                          <Icon size={17} aria-hidden />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium leading-5 text-text-primary">
                            {item.title}
                          </span>
                          <span className="block truncate text-xs leading-4 tabular-nums text-text-faint">
                            {meta}
                          </span>
                        </span>
                      </>
                    );

                    return (
                      <div key={item.id} className="flex min-w-0 items-center gap-1 py-1.5 first:pt-0 last:pb-0">
                        {previewable ? (
                          <button
                            type="button"
                            onClick={() => openFileItem(item)}
                            aria-label={`Open ${item.title}`}
                            title={`Open ${item.title}`}
                            className={cx(
                              "flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1 text-left transition-colors hover:bg-surface-selected md:min-h-10",
                              DS.focus,
                            )}
                          >
                            {rowLead}
                          </button>
                        ) : (
                          <a
                            href={item.downloadUrl}
                            download={item.name}
                            aria-label={`Download ${item.name}`}
                            title={`Download ${item.name}`}
                            className={cx(
                              "flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1 text-left transition-colors hover:bg-surface-selected md:min-h-10",
                              DS.focus,
                            )}
                          >
                            {rowLead}
                          </a>
                        )}
                        <div className="flex shrink-0 items-center">
                          {tabUrl && (
                            <a
                              href={tabUrl}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`Open ${item.title} in a new tab`}
                              title="Open in new tab"
                              className={actionButtonClass}
                            >
                              <ExternalLink size={14} aria-hidden="true" />
                            </a>
                          )}
                          <a
                            href={item.downloadUrl}
                            download={item.name}
                            aria-label={`Download ${item.name}`}
                            title={`Download ${item.name}`}
                            className={actionButtonClass}
                          >
                            <Download size={14} aria-hidden="true" />
                          </a>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Section>
            )}
          </div>
        )}
      </div>

      {activeVisual && (
        <VisualArtifactModal visual={activeVisual} onClose={() => setActiveVisual(null)} />
      )}
    </div>
  );
}
