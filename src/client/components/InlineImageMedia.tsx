import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { Download, ExternalLink, Maximize2 } from "lucide-react";
import { API_BASE, type VisualArtifact } from "../api";
import { DS, cx } from "../design/tokens";
import {
  buildInlineImageFromMarkdown,
  buildInlineImageFromVisual,
  extractRenderedMarkdownImages,
  resolveGalleryLayout,
  type InlineImageItem,
} from "../lib/inline-images";
import { getCachedImageSize } from "../lib/image-dimensions";
import { ImageTabCorner, TILE_CORNER_BUTTON, showImages } from "./ChatAttachments";
import ChatImage from "./ChatImage";
import { imageTabUrl, isVectorImage } from "./file-preview";
import type { ViewerImage } from "./image-viewer";

const MAX_VISIBLE_TILES = 6;

interface ThumbEntry {
  key: string;
  cropped: boolean;
}

interface ResponseImageGalleryContextValue {
  visualsByCanonicalUrl?: ReadonlyMap<string, VisualArtifact>;
  registerThumb: (element: HTMLImageElement | null, key: string, cropped: boolean) => void;
  openImage: (
    target: InlineImageItem,
    clickedElement: HTMLImageElement | null,
    fallbackItems?: readonly InlineImageItem[],
    fallbackIndex?: number,
  ) => void;
}

const ResponseImageGalleryContext = createContext<ResponseImageGalleryContextValue | null>(null);

function itemMatchKey(item: Pick<InlineImageItem, "canonicalUrl" | "src">): string {
  return item.canonicalUrl ?? item.src;
}

function toViewerImage(
  item: InlineImageItem,
  element: HTMLImageElement | null | undefined,
  cropped: boolean,
): ViewerImage {
  return {
    src: item.src,
    name: item.title,
    fileName: item.downloadName,
    downloadUrl: item.downloadUrl,
    alt: item.alt,
    ...(item.caption ? { caption: item.caption } : {}),
    element: element ?? null,
    cropped,
  };
}

export function useResponseImageGallery(): ResponseImageGalleryContextValue | null {
  return useContext(ResponseImageGalleryContext);
}

interface ResponseImageGalleryProviderProps {
  markdown: string;
  attachedVisuals?: readonly VisualArtifact[];
  visualsByCanonicalUrl?: ReadonlyMap<string, VisualArtifact>;
  children: ReactNode;
}

/** Coordinates response-wide PhotoSwipe navigation across inline and docked images in one reply. */
export function ResponseImageGalleryProvider({
  markdown,
  attachedVisuals,
  visualsByCanonicalUrl,
  children,
}: ResponseImageGalleryProviderProps) {
  const allImages = useMemo<InlineImageItem[]>(() => {
    const markdownImages = extractRenderedMarkdownImages(markdown).map((img) =>
      buildInlineImageFromMarkdown(img, API_BASE, visualsByCanonicalUrl),
    );
    const dockedImages = (attachedVisuals ?? []).map((visual) =>
      buildInlineImageFromVisual(visual, API_BASE),
    );
    return [...markdownImages, ...dockedImages];
  }, [attachedVisuals, markdown, visualsByCanonicalUrl]);

  const allImagesRef = useRef(allImages);
  allImagesRef.current = allImages;
  const thumbsRef = useRef<Map<HTMLImageElement, ThumbEntry>>(new Map());

  const registerThumb = useCallback((element: HTMLImageElement | null, key: string, cropped: boolean) => {
    const map = thumbsRef.current;
    if (!element) {
      for (const [el] of map) {
        if (!el.isConnected) map.delete(el);
      }
      return;
    }
    map.set(element, { key, cropped });
  }, []);

  const openImage = useCallback((
    target: InlineImageItem,
    clickedElement: HTMLImageElement | null,
    fallbackItems?: readonly InlineImageItem[],
    fallbackIndex = 0,
  ) => {
    const list = allImagesRef.current.length > 0 ? allImagesRef.current : (fallbackItems ?? [target]);
    const targetKey = itemMatchKey(target);
    const thumbByKey = new Map<string, { element: HTMLImageElement; cropped: boolean }>();
    for (const [el, meta] of thumbsRef.current) {
      if (!el.isConnected) {
        thumbsRef.current.delete(el);
        continue;
      }
      if (!thumbByKey.has(meta.key)) thumbByKey.set(meta.key, { element: el, cropped: meta.cropped });
    }

    let startIndex = -1;
    if (allImagesRef.current.length > 0) {
      startIndex = list.findIndex((item) => itemMatchKey(item) === targetKey);
    } else {
      startIndex = Math.min(Math.max(fallbackIndex, 0), Math.max(list.length - 1, 0));
    }
    if (startIndex < 0) startIndex = 0;

    const clickedMeta = clickedElement ? thumbsRef.current.get(clickedElement) : undefined;
    const slides = list.map((item, index) => {
      if (index === startIndex && clickedElement) {
        return toViewerImage(item, clickedElement, clickedMeta?.cropped ?? false);
      }
      const registered = thumbByKey.get(itemMatchKey(item));
      return toViewerImage(item, registered?.element ?? null, registered?.cropped ?? false);
    });
    showImages(slides, startIndex);
  }, []);

  const value = useMemo<ResponseImageGalleryContextValue>(
    () => ({ visualsByCanonicalUrl, registerThumb, openImage }),
    [openImage, registerThumb, visualsByCanonicalUrl],
  );

  return (
    <ResponseImageGalleryContext.Provider value={value}>
      {children}
    </ResponseImageGalleryContext.Provider>
  );
}

/** A single standalone inline image with a quiet caption bar or minimal hover actions. */
export function InlineImageFigure({ item }: { item: InlineImageItem }) {
  const gallery = useResponseImageGallery();
  const imgRef = useRef<HTMLImageElement | null>(null);
  const matchKey = itemMatchKey(item);
  const tabUrl = imageTabUrl(item.src);
  const showCaptionBar = item.hasExplicitTitle || Boolean(item.caption) || Boolean(item.meta);
  const actionClass = cx(DS.button.base, DS.button.icon.sm, DS.button.variant.ghost);

  const handleOpen = useCallback((element: HTMLImageElement | null) => {
    if (gallery) gallery.openImage(item, element, [item], 0);
    else showImages([toViewerImage(item, element, false)], 0);
  }, [gallery, item]);

  const setImgRef = useCallback((element: HTMLImageElement | null) => {
    imgRef.current = element;
    gallery?.registerThumb(element, matchKey, false);
  }, [gallery, matchKey]);

  return (
    <figure className="not-prose my-3 flex w-fit min-w-[min(100%,15rem)] max-w-full flex-col gap-1.5" data-inline-image-figure="">
      <div className="group relative w-fit max-w-full">
        <ChatImage
          src={item.src}
          alt={item.alt}
          name={item.title}
          title={item.caption ?? item.title}
          ariaLabel={`Open image ${item.title}`}
          width={item.width}
          height={item.height}
          maxHeightPx={440}
          maxWidthPx={680}
          fallbackWidthPx={480}
          isVector={isVectorImage(item.src)}
          referrerPolicy={item.external ? "no-referrer" : undefined}
          externalHref={item.external ? item.src : undefined}
          onOpen={handleOpen}
          imgRef={setImgRef}
        />
        {!showCaptionBar && (
          <>
            <ImageTabCorner src={item.src} name={item.title} />
            <a
              href={item.downloadUrl}
              download={item.downloadName}
              title={`Download ${item.downloadName}`}
              aria-label={`Download ${item.downloadName}`}
              className={cx(TILE_CORNER_BUTTON, "right-6 [@media(hover:none)]:hidden")}
            >
              <Download size={12} aria-hidden />
            </a>
          </>
        )}
      </div>

      {showCaptionBar && (
        <figcaption className="flex w-0 min-w-full items-start gap-2 px-0.5">
          <div className="min-w-0 flex-1">
            {item.hasExplicitTitle && (
              <div className="truncate text-[13px] font-medium leading-5 text-text-primary" title={item.title}>
                {item.title}
              </div>
            )}
            {item.meta && (
              <div className="truncate text-xs tabular-nums leading-4 text-text-faint">{item.meta}</div>
            )}
            {item.caption && (
              <p className="mt-0.5 text-[13px] leading-relaxed text-text-secondary">{item.caption}</p>
            )}
          </div>
          <div className="-my-1 flex shrink-0 items-center">
            <button
              type="button"
              title="Expand"
              aria-label={`View full size: ${item.title}`}
              className={actionClass}
              onClick={() => handleOpen(imgRef.current)}
            >
              <Maximize2 size={14} aria-hidden />
            </button>
            {tabUrl && (
              <a
                href={tabUrl}
                target="_blank"
                rel="noreferrer"
                title="Open in new tab"
                aria-label={`Open ${item.title} in a new tab`}
                className={actionClass}
              >
                <ExternalLink size={14} aria-hidden />
              </a>
            )}
            <a
              href={item.downloadUrl}
              download={item.downloadName}
              title={`Download ${item.downloadName}`}
              aria-label={`Download ${item.downloadName}`}
              className={actionClass}
            >
              <Download size={14} aria-hidden />
            </a>
          </div>
        </figcaption>
      )}
    </figure>
  );
}

/** A responsive, aspect-aware grid for two or more inline or docked response images. */
export function InlineImageGallery({ items }: { items: readonly InlineImageItem[] }) {
  const gallery = useResponseImageGallery();
  const [, setLayoutVersion] = useState(0);
  const thumbRefs = useRef<Array<HTMLImageElement | null>>([]);
  const visible = items.slice(0, MAX_VISIBLE_TILES);
  const overflowCount = Math.max(0, items.length - MAX_VISIBLE_TILES);
  const layout = resolveGalleryLayout(visible, getCachedImageSize);

  const handleDimensionsChange = useCallback(() => {
    setLayoutVersion((version) => version + 1);
  }, []);

  if (items.length === 0) return null;
  if (items.length === 1) return <InlineImageFigure item={items[0]!} />;

  return (
    <div
      className={cx("not-prose my-3 grid w-full max-w-[44rem] gap-2", layout.columnsClass)}
      data-inline-image-gallery=""
    >
      {visible.map((item, index) => {
        const fit = layout.tileFit[index] ?? "cover";
        const isOverflowTile = overflowCount > 0 && index === MAX_VISIBLE_TILES - 1;
        const matchKey = itemMatchKey(item);
        const ariaLabel = isOverflowTile
          ? `Open ${item.title} and ${overflowCount} more images`
          : `Open image ${item.title}`;

        const handleOpen = (element: HTMLImageElement | null) => {
          if (gallery) {
            gallery.openImage(item, element, items, index);
            return;
          }
          showImages(
            items.map((candidate, candidateIndex) => toViewerImage(
              candidate,
              candidateIndex < MAX_VISIBLE_TILES ? thumbRefs.current[candidateIndex] : null,
              (layout.tileFit[candidateIndex] ?? "cover") === "cover",
            )),
            index,
          );
        };

        return (
          <figure key={`${item.src}-${index}`} className="m-0 flex min-w-0 flex-col gap-1">
            <div className="group relative min-w-0">
              <ChatImage
                src={item.src}
                alt={item.alt}
                name={item.title}
                title={item.caption ? `${item.title} — ${item.caption}` : item.title}
                ariaLabel={ariaLabel}
                width={item.width}
                height={item.height}
                mode={fit}
                sizing="fill"
                isVector={isVectorImage(item.src)}
                referrerPolicy={item.external ? "no-referrer" : undefined}
                externalHref={item.external ? item.src : undefined}
                className={cx("w-full rounded-xl", layout.aspectClass)}
                onOpen={handleOpen}
                onDimensionsChange={handleDimensionsChange}
                imgRef={(element) => {
                  thumbRefs.current[index] = element;
                  gallery?.registerThumb(element, matchKey, fit === "cover");
                }}
              />
              {isOverflowTile ? (
                <span
                  className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-surface-canvas/60"
                  aria-hidden="true"
                >
                  <span className="rounded-lg border border-surface-edge bg-surface-overlay px-2.5 py-1 text-sm font-semibold tabular-nums text-text-primary">
                    +{overflowCount}
                  </span>
                </span>
              ) : (
                <ImageTabCorner src={item.src} name={item.title} />
              )}
            </div>
            {item.hasExplicitTitle && (
              <figcaption
                className="truncate px-0.5 text-xs font-medium leading-4 text-text-secondary"
                title={item.caption ? `${item.title} — ${item.caption}` : item.title}
              >
                {item.title}
              </figcaption>
            )}
          </figure>
        );
      })}
    </div>
  );
}

/** Unembedded turn image visuals docked onto an assistant reply. */
export function DockedResponseImages({ visuals }: { visuals: readonly VisualArtifact[] }) {
  const items = useMemo(
    () => visuals.map((visual) => buildInlineImageFromVisual(visual, API_BASE)),
    [visuals],
  );
  if (items.length === 0) return null;
  if (items.length === 1) return <InlineImageFigure item={items[0]!} />;
  return <InlineImageGallery items={items} />;
}
