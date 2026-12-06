export type SessionAttachmentOrigin = "user" | "assistant";

export type SessionAttachmentSource = "upload" | "outbound" | "visual" | "generated";

export type SessionAttachmentKind =
  | "image"
  | "diagram"
  | "chart"
  | "html"
  | "pdf"
  | "markdown"
  | "table"
  | "audio"
  | "video"
  | "text"
  | "file";

export type SessionVisualKind = "image" | "mermaid" | "vega-lite" | "html";

export interface SessionAttachmentItem {
  /** Stable unique identifier within the session, prefixed by source. */
  id: string;
  source: SessionAttachmentSource;
  origin: SessionAttachmentOrigin;
  /** Display title: visual title when present, otherwise the file name. */
  title: string;
  /** File name used for downloads and preview kind detection. */
  name: string;
  mimeType: string;
  size: number;
  kind: SessionAttachmentKind;
  /** Relative API URL (e.g. "/api/sessions/..."), prefixed with API_BASE on the client. */
  url: string;
  downloadUrl: string;
  /** ISO-8601 timestamp for chronological ordering (newest first). */
  createdAt: string;
  caption?: string;
  altText?: string;
  visualKind?: SessionVisualKind;
  artifactId?: string;
  sourceEventId?: string;
}

export interface SessionAttachmentsCounts {
  total: number;
  assistant: number;
  user: number;
}

export interface SessionAttachmentsResponse {
  sessionId: string;
  items: SessionAttachmentItem[];
  counts: SessionAttachmentsCounts;
}
