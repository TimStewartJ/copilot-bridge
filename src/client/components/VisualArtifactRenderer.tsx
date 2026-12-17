import type { VisualArtifact } from "../api";
import ChatImage from "./ChatImage";
import HtmlSandboxVisual from "./HtmlSandboxVisual";
import MermaidVisual from "./MermaidVisual";
import VegaLiteVisual from "./VegaLiteVisual";
import type { VisualDisplayMode, VisualViewport } from "./visualDisplay";

interface VisualArtifactRendererProps {
  visual: VisualArtifact;
  mode: VisualDisplayMode;
  viewport?: VisualViewport;
  onOpenImage?: (element: HTMLImageElement | null) => void;
  imgRef?: (element: HTMLImageElement | null) => void;
}

function ImageVisual({ visual, mode, onOpenImage, imgRef }: VisualArtifactRendererProps) {
  const altText = visual.altText ?? visual.title;

  if (mode === "focus") {
    return (
      <div
        className="flex h-full min-h-0 w-full items-center justify-center overflow-auto"
        data-lightbox-backdrop=""
      >
        <img
          src={visual.url}
          alt={altText}
          decoding="async"
          className="max-h-full max-w-full rounded-lg object-contain"
        />
      </div>
    );
  }

  return (
    <ChatImage
      src={visual.url}
      alt={altText}
      name={visual.title}
      ariaLabel={`View full size: ${visual.title}`}
      width={visual.width}
      height={visual.height}
      maxHeightPx={448}
      fallbackWidthPx={480}
      className="mx-auto"
      onOpen={onOpenImage}
      imgRef={imgRef}
    />
  );
}

export default function VisualArtifactRenderer(props: VisualArtifactRendererProps) {
  const { visual, mode, viewport } = props;
  if (visual.kind === "mermaid") {
    return <MermaidVisual visual={visual} mode={mode} viewport={viewport} />;
  }
  if (visual.kind === "vega-lite") {
    return <VegaLiteVisual visual={visual} mode={mode} viewport={viewport} />;
  }
  if (visual.kind === "html") {
    return <HtmlSandboxVisual visual={visual} mode={mode} viewport={viewport} />;
  }
  return <ImageVisual {...props} />;
}
