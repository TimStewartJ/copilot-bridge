import { useRef, useState } from "react";
import { API_BASE, type VisualArtifact } from "../api";
import VisualArtifactModal from "./VisualArtifactModal";
import VisualArtifactRenderer from "./VisualArtifactRenderer";
import { cx } from "../design/tokens";
import { describeVisualKind, withAppBase } from "./visualDisplay";
import { formatFileSize, PreviewCaption, showImages } from "./ChatAttachments";

interface VisualArtifactCardProps {
  visual: VisualArtifact;
}

/** A published visual in one frame, with a caption line and Expand and Download beside it. */
export default function VisualArtifactCard({ visual: published }: VisualArtifactCardProps) {
  const visual = withAppBase(published, API_BASE);
  const [modalOpen, setModalOpen] = useState(false);
  const isImage = visual.kind === "image";
  const { label: kindLabel, Icon: KindIcon } = describeVisualKind(visual.kind);
  const meta = [kindLabel, formatFileSize(visual.size)].filter(Boolean).join(" · ");
  const imageRef = useRef<HTMLImageElement | null>(null);
  const openImage = (element: HTMLImageElement | null) => {
    showImages([{
      src: visual.url,
      name: visual.title,
      fileName: visual.displayName,
      downloadUrl: visual.downloadUrl,
      alt: visual.altText ?? visual.title,
      element,
    }], 0);
  };
  const expand = () => {
    if (isImage) openImage(imageRef.current);
    else setModalOpen(true);
  };

  return (
    <>
      <figure className={cx("m-0 flex min-w-0 flex-col gap-2", isImage ? "w-fit min-w-[min(100%,15rem)] max-w-full" : "w-full")}>
        {isImage ? (
          <VisualArtifactRenderer
            visual={visual}
            mode="inline"
            onOpenImage={openImage}
            imgRef={(element) => { imageRef.current = element; }}
          />
        ) : (
          <div className="min-w-0 overflow-hidden rounded-2xl border border-surface-edge bg-surface-group">
            <VisualArtifactRenderer visual={visual} mode="inline" />
          </div>
        )}

        <PreviewCaption
          Icon={KindIcon}
          title={visual.title}
          meta={meta}
          note={visual.caption}
          onExpand={expand}
          tabUrl={isImage ? visual.url : undefined}
          downloadUrl={visual.downloadUrl}
          downloadName={visual.displayName}
          className={isImage ? "w-0 min-w-full" : undefined}
        />
      </figure>

      {modalOpen && (
        <VisualArtifactModal visual={visual} onClose={() => setModalOpen(false)} />
      )}
    </>
  );
}
