import { useCallback, useLayoutEffect, useRef, useState, type ImgHTMLAttributes } from "react";
import { ExternalLink, ImageOff } from "lucide-react";
import { isValidImageDimensions, type ImageDimensions } from "../../shared/image-dimensions";
import { Button } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { computeImageFrameLayout, getCachedImageSize, recordImageSize } from "../lib/image-dimensions";

interface ChatImageProps {
  src: string;
  alt: string;
  name: string;
  title?: string;
  ariaLabel?: string;
  width?: number;
  height?: number;
  mode?: "contain" | "cover";
  /** Fill lets a parent or className control box geometry in both contain and cover modes. */
  sizing?: "intrinsic" | "fill";
  maxHeightPx?: number;
  maxWidthPx?: number;
  fallbackWidthPx?: number;
  isVector?: boolean;
  asSpan?: boolean;
  referrerPolicy?: ImgHTMLAttributes<HTMLImageElement>["referrerPolicy"];
  /** Shown alongside Retry when an external image fails to load. */
  externalHref?: string;
  className?: string;
  onOpen?: (img: HTMLImageElement | null) => void;
  onError?: () => void;
  onDimensionsChange?: (dims: ImageDimensions) => void;
  imgRef?: (el: HTMLImageElement | null) => void;
}

interface ImageRequest {
  src: string;
  retryCount: number;
  status: "loading" | "loaded" | "failed";
  natural?: ImageDimensions;
}

function requestImage(src: string, retryCount = 0): ImageRequest {
  return { src, retryCount, status: "loading" };
}

function withRetry(src: string, retryCount: number): string {
  if (!retryCount || /^(?:data|blob):/i.test(src.trimStart())) return src;
  const hash = src.indexOf("#");
  const base = hash === -1 ? src : src.slice(0, hash);
  return `${base}${base.includes("?") ? "&" : "?"}retry=${retryCount}${hash === -1 ? "" : src.slice(hash)}`;
}

/** Frames a transcript image before the browser decodes it. */
export default function ChatImage({
  src,
  alt,
  name,
  title = name,
  ariaLabel,
  width,
  height,
  mode = "contain",
  sizing = "intrinsic",
  maxHeightPx = 384,
  maxWidthPx,
  fallbackWidthPx = 448,
  isVector = false,
  asSpan = false,
  referrerPolicy,
  externalHref,
  className,
  onOpen,
  onError,
  onDimensionsChange,
  imgRef,
}: ChatImageProps) {
  const internalImgRef = useRef<HTMLImageElement | null>(null);
  const lastKnownSizeRef = useRef<ImageDimensions | undefined>(undefined);
  const [request, setRequest] = useState(() => requestImage(src));
  if (request.src !== src) setRequest(requestImage(src));

  const effectiveSrc = withRetry(src, request.retryCount);
  const declared = typeof width === "number" && typeof height === "number" && isValidImageDimensions(width, height)
    ? { width, height }
    : undefined;
  const known = request.natural ?? declared ?? getCachedImageSize(src) ?? lastKnownSizeRef.current;
  const loaded = request.status === "loaded";
  const failed = request.status === "failed";

  useLayoutEffect(() => {
    lastKnownSizeRef.current = known;
  }, [known]);

  const setImg = useCallback((element: HTMLImageElement | null) => {
    internalImgRef.current = element;
    imgRef?.(element);
  }, [imgRef]);

  const markLoaded = useCallback(({ naturalWidth, naturalHeight }: HTMLImageElement) => {
    if (naturalWidth > 0 && naturalHeight > 0) recordImageSize(src, naturalWidth, naturalHeight);
    const natural = isValidImageDimensions(naturalWidth, naturalHeight)
      ? { width: naturalWidth, height: naturalHeight }
      : undefined;
    if (natural) onDimensionsChange?.(natural);
    setRequest((current) => (
      current.status === "loaded" && current.natural?.width === natural?.width && current.natural?.height === natural?.height
        ? current
        : { ...current, status: "loaded", natural }
    ));
  }, [onDimensionsChange, src]);

  // Reveal complete cache hits before the browser paints the new frame.
  useLayoutEffect(() => {
    const image = internalImgRef.current;
    if (image?.complete && image.naturalWidth > 0) markLoaded(image);
  }, [effectiveSrc, markLoaded, request.retryCount]);

  const layout = computeImageFrameLayout(known, { maxHeightPx, maxWidthPx, fallbackWidthPx });
  const style = mode === "cover" || sizing === "fill"
    ? undefined
    : isVector
      ? { aspectRatio: layout.aspectRatio, maxHeight: maxHeightPx }
      : { width: `${layout.widthPx}px`, maxWidth: "100%", aspectRatio: layout.aspectRatio };
  const frameClass = cx(
    "relative block max-w-full overflow-hidden rounded-2xl border border-surface-edge",
    isVector && !failed ? "bg-white" : "bg-surface-inset",
    isVector && mode === "contain" && sizing === "intrinsic" && "w-72",
    failed && !onError && "min-h-24 min-w-44",
    className,
  );
  const Frame = asSpan ? "span" : "div";
  const media = failed ? null : (
    <>
      <img
        key={effectiveSrc}
        ref={setImg}
        src={effectiveSrc}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy={referrerPolicy}
        width={known?.width}
        height={known?.height}
        onLoad={(event) => markLoaded(event.currentTarget)}
        onError={() => {
          setRequest((current) => ({ ...current, status: "failed" }));
          onError?.();
        }}
        className={cx(
          "absolute inset-0 m-0 block h-full w-full transition-opacity duration-150 motion-reduce:transition-none",
          mode === "cover" ? "object-cover" : "object-contain",
          loaded ? "opacity-100" : "opacity-0",
        )}
      />
      {!loaded && <span className="pointer-events-none absolute inset-0 chat-image-shimmer" aria-hidden="true" />}
    </>
  );

  if (!failed && onOpen) {
    return (
      <button
        type="button"
        title={title}
        aria-label={ariaLabel ?? `Open image ${name}`}
        className={cx(frameClass, "cursor-zoom-in transition-opacity hover:opacity-90 motion-reduce:transition-none", DS.focus)}
        style={style}
        onClick={() => onOpen(internalImgRef.current)}
      >
        {media}
      </button>
    );
  }

  return (
    <Frame className={frameClass} title={title} style={style}>
      {media}
      {failed && !onError && (
        <span className={cx("absolute inset-0 flex flex-col items-center justify-center gap-1.5 px-2 text-center", DS.text.empty)}>
          <ImageOff size={16} aria-hidden />
          <span>Image unavailable</span>
          <span className="flex flex-wrap items-center justify-center gap-1.5">
            <Button size="sm" onClick={() => setRequest(requestImage(src, request.retryCount + 1))}>Retry</Button>
            {externalHref && (
              <a
                href={externalHref}
                target="_blank"
                rel="noreferrer"
                className={cx(DS.button.base, DS.button.size.sm, DS.button.variant.ghost, DS.focus)}
              >
                <ExternalLink size={12} aria-hidden />
                <span>Open</span>
              </a>
            )}
          </span>
        </span>
      )}
    </Frame>
  );
}
