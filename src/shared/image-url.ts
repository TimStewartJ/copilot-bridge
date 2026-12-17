export type SessionImageUrlKind = "attachments" | "files" | "images" | "visuals";

export interface ParsedSessionImageUrl {
  sessionId: string;
  kind: SessionImageUrlKind;
  segment: string;
  canonicalUrl: string;
}

const SESSION_IMAGE_PATH_RE =
  /^(?:\/staging\/[^/]+)?\/api\/sessions\/([a-f0-9-]{36})\/(attachments|files|images|visuals)\/([^/?#]+)$/i;

/** Encodes a URL path segment identically to the server's attachment URL builder. */
export function encodeImageUrlSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function extractLocalPath(rawUrl: string, allowedOrigin?: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) {
    const end = trimmed.search(/[?#]/);
    return end === -1 ? trimmed : trimmed.slice(0, end);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (allowedOrigin && parsed.origin !== allowedOrigin) return null;
      if (!allowedOrigin) return null;
      return parsed.pathname;
    } catch {
      return null;
    }
  }
  return null;
}

/** Parses a local Bridge session image URL into sessionId, kind, segment, and canonical key. */
export function parseSessionImageUrl(
  rawUrl: string,
  allowedOrigin?: string,
): ParsedSessionImageUrl | null {
  const pathname = extractLocalPath(rawUrl, allowedOrigin);
  if (!pathname) return null;
  const match = SESSION_IMAGE_PATH_RE.exec(pathname);
  if (!match) return null;
  const sessionId = match[1]!;
  const kind = match[2]!.toLowerCase() as SessionImageUrlKind;
  let segment: string;
  try {
    segment = decodeURIComponent(match[3]!);
  } catch {
    return null;
  }
  if (!segment || segment === "." || segment === ".." || /[\\/]/.test(segment)) return null;
  const canonicalUrl =
    `/api/sessions/${encodeImageUrlSegment(sessionId)}/${kind}/${encodeImageUrlSegment(segment)}`;
  return { sessionId, kind, segment, canonicalUrl };
}

/** Builds a stable cache key for an image URL, skipping data: URLs and stripping retry params. */
export function normalizeImageCacheKey(rawUrl: string, currentOrigin?: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("data:")) return null;
  const local = parseSessionImageUrl(trimmed, currentOrigin);
  if (local) return local.canonicalUrl;
  try {
    const base = currentOrigin ?? "http://bridge.local";
    const parsed = new URL(trimmed, base);
    if (parsed.protocol === "blob:") return trimmed;
    parsed.searchParams.delete("retry");
    parsed.hash = "";
    return trimmed.startsWith("/") ? `${parsed.pathname}${parsed.search}` : parsed.toString();
  } catch {
    return trimmed;
  }
}
