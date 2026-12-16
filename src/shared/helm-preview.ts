export type HelmPreviewTone = "normal" | "attention" | "muted" | "error";

export interface HelmPanePreview {
  text: string;
  tone: HelmPreviewTone;
}
