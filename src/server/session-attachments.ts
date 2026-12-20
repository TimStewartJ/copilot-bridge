import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { open, readdir, readFile, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type {
  SessionAttachmentItem,
  SessionAttachmentKind,
  SessionAttachmentsResponse,
  SessionVisualKind,
} from "../shared/session-attachments.js";
import { isRecord } from "../shared/is-record.js";
import { scanJsonlRecords, withoutCarriageReturn } from "./jsonl-lines.js";
import {
  getOutboundAttachmentDir,
  getSessionFilesDir,
  getSessionGeneratedImagesDir,
  inferOutboundAttachmentMimeType,
  isCanonicalSessionId,
  isInlineRenderableAttachment,
} from "./outbound-attachments.js";
import { isPathAtOrUnder } from "./path-utils.js";
import { getVisualsDir, isCanonicalArtifactId, type VisualArtifactMeta } from "./visual-artifacts.js";

const USER_MESSAGE_MARKER = Buffer.from("\"user.message\"");
const ATTACHMENTS_MARKER = Buffer.from("\"attachments\"");
const FINGERPRINT_BYTES = 4 * 1024;
const MAX_UPLOAD_CACHE_ENTRIES = 64;
const MAX_SCAN_CONCURRENCY = 4;
const MAX_PARSED_USER_RECORD_BYTES = 8 * 1024 * 1024;

const KIND_BY_EXTENSION: Record<string, SessionAttachmentKind> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", svg: "image", avif: "image",
  md: "markdown", markdown: "markdown",
  csv: "table", tsv: "table",
  html: "html", htm: "html",
  pdf: "pdf",
  mp3: "audio", wav: "audio", m4a: "audio", ogg: "audio",
  mp4: "video", webm: "video", mov: "video",
};

const OPAQUE_EXTENSIONS = new Set([
  "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "cab", "jar", "iso", "dmg",
  "doc", "docx", "xls", "xlsx", "ods", "odt", "ppt", "pptx", "rtf",
  "exe", "dll", "so", "bin", "msi", "apk", "wasm", "class", "db", "sqlite",
  "ttf", "otf", "woff", "woff2", "ico", "psd", "heic", "tiff", "tif",
  "flac", "aac", "avi", "mkv", "wmv",
]);

interface UserUploadRef {
  fileName: string;
  mimeType?: string;
  createdAt?: string;
  sourceEventId?: string;
}

interface UploadScanCacheEntry {
  completeEnd: number;
  headHash: string;
  tailHash: string;
  uploads: Map<string, UserUploadRef>;
}

const uploadScanCache = new Map<string, UploadScanCacheEntry>();
const inFlightUploadScans = new Map<string, Promise<Map<string, UserUploadRef>>>();

let activeScans = 0;
const scanQueue: Array<() => void> = [];

async function withScanSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeScans >= MAX_SCAN_CONCURRENCY) {
    await new Promise<void>((resolve) => scanQueue.push(resolve));
  }
  activeScans += 1;
  try {
    return await fn();
  } finally {
    activeScans -= 1;
    const next = scanQueue.shift();
    if (next) next();
  }
}

/** Clears the incremental user-upload scan cache (for tests). */
export function clearSessionAttachmentsCache(sessionId?: string): void {
  if (!sessionId) {
    uploadScanCache.clear();
    return;
  }
  for (const key of uploadScanCache.keys()) {
    if (key.includes(sessionId)) uploadScanCache.delete(key);
  }
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

function inferAttachmentKind(name: string, mimeType: string): SessionAttachmentKind {
  const ext = fileExtension(name);
  if (ext && ext in KIND_BY_EXTENSION) return KIND_BY_EXTENSION[ext];
  if (ext && OPAQUE_EXTENSIONS.has(ext)) return "file";
  const mime = mimeType.toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/html") return "html";
  if (mime === "text/markdown") return "markdown";
  if (mime === "text/csv" || mime === "text/tab-separated-values") return "table";
  return ext ? "text" : "file";
}

function visualKindToAttachmentKind(kind: SessionVisualKind): SessionAttachmentKind {
  if (kind === "mermaid") return "diagram";
  if (kind === "vega-lite") return "chart";
  if (kind === "html") return "html";
  return "image";
}

function isSessionUploadPath(rawPath: string, sessionId: string): boolean {
  const parts = rawPath.split(/[\\/]/).filter(Boolean);
  const count = parts.length;
  return count >= 4
    && parts[count - 2] === "files"
    && parts[count - 3].toLowerCase() === sessionId.toLowerCase()
    && parts[count - 4] === "session-state";
}

/** Returns a trimmed direct filename under files/, or null for empty or traversal inputs. */
export function safeDirectName(rawName: string): string | null {
  const name = rawName.trim();
  if (!name || basename(name) !== name || name.includes("..") || name.includes("/") || name.includes("\\")) {
    return null;
  }
  return name;
}

async function readSafeDirents(dirPath: string): Promise<Dirent[]> {
  try {
    return await readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function resolveSafeDirectFile(
  realDir: string,
  dirPath: string,
  fileName: string,
): Promise<{ filePath: string; size: number; mtimeIso: string } | null> {
  if (!safeDirectName(fileName)) return null;
  const candidate = join(dirPath, fileName);
  try {
    const resolved = await realpath(candidate);
    if (!isPathAtOrUnder(realDir, resolved) || dirname(resolved) !== realDir) return null;
    const fileStat = await stat(resolved);
    if (!fileStat.isFile()) return null;
    return { filePath: resolved, size: fileStat.size, mtimeIso: fileStat.mtime.toISOString() };
  } catch {
    return null;
  }
}

async function hashFileSlice(file: FileHandle, start: number, length: number): Promise<string> {
  if (length <= 0) return "";
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, start);
  return createHash("sha1").update(buffer.subarray(0, bytesRead)).digest("hex");
}

function extractUserUploadsFromRecord(
  record: Buffer,
  sessionId: string,
  uploads: Map<string, UserUploadRef>,
): void {
  const trimmed = withoutCarriageReturn(record);
  if (trimmed.length === 0 || trimmed.length > MAX_PARSED_USER_RECORD_BYTES) return;
  if (!trimmed.includes(USER_MESSAGE_MARKER) || !trimmed.includes(ATTACHMENTS_MARKER)) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.toString("utf8"));
  } catch {
    return;
  }
  if (!isRecord(parsed) || parsed.type !== "user.message") return;
  const data = isRecord(parsed.data) ? parsed.data : undefined;
  const rawAttachments = data?.attachments;
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return;

  const source = typeof data?.source === "string" ? data.source.trim().toLowerCase() : "";
  if (source === "system" || source.startsWith("skill-") || source.startsWith("skill:")) return;
  if (data?.agentId !== undefined || data?.parentToolCallId !== undefined) return;

  const rawTimestamp = typeof data?.timestamp === "string"
    ? data.timestamp
    : typeof parsed.timestamp === "string"
      ? parsed.timestamp
      : undefined;
  const sourceEventId = typeof parsed.id === "string" ? parsed.id : undefined;

  for (const item of rawAttachments) {
    if (!isRecord(item)) continue;
    let fileName: string | null = null;
    let mimeType: string | undefined;
    if (item.type === "blob" && typeof item.displayName === "string") {
      fileName = safeDirectName(item.displayName);
      if (typeof item.mimeType === "string" && item.mimeType) mimeType = item.mimeType;
    } else if (item.type === "file" && typeof item.path === "string" && isSessionUploadPath(item.path, sessionId)) {
      const parts = item.path.split(/[\\/]/).filter(Boolean);
      fileName = safeDirectName(parts[parts.length - 1] ?? "");
    }
    if (!fileName) continue;
    uploads.set(fileName, {
      fileName,
      ...(mimeType ? { mimeType } : {}),
      ...(rawTimestamp ? { createdAt: rawTimestamp } : {}),
      ...(sourceEventId ? { sourceEventId } : {}),
    });
  }
}

function setUploadCache(cacheKey: string, entry: UploadScanCacheEntry): void {
  uploadScanCache.delete(cacheKey);
  uploadScanCache.set(cacheKey, entry);
  if (uploadScanCache.size > MAX_UPLOAD_CACHE_ENTRIES) {
    const oldest = uploadScanCache.keys().next().value;
    if (oldest !== undefined) uploadScanCache.delete(oldest);
  }
}

async function scanUserUploadsFromEvents(
  eventsPath: string,
  sessionId: string,
): Promise<Map<string, UserUploadRef>> {
  const existing = inFlightUploadScans.get(eventsPath);
  if (existing) return existing;

  const promise = withScanSlot(async () => {
    let file: FileHandle | undefined;
    try {
      file = await open(eventsPath, "r");
      const fileStat = await file.stat();
      if (!fileStat.isFile() || fileStat.size === 0) {
        uploadScanCache.delete(eventsPath);
        return new Map<string, UserUploadRef>();
      }

      const cached = uploadScanCache.get(eventsPath);
      const headLen = Math.min(FINGERPRINT_BYTES, fileStat.size);
      const headHash = await hashFileSlice(file, 0, headLen);

      let startOffset = 0;
      let uploads = new Map<string, UserUploadRef>();

      if (cached && fileStat.size >= cached.completeEnd && cached.headHash === headHash) {
        const tailStart = Math.max(0, cached.completeEnd - FINGERPRINT_BYTES);
        const tailHash = await hashFileSlice(file, tailStart, cached.completeEnd - tailStart);
        if (tailHash === cached.tailHash) {
          if (fileStat.size === cached.completeEnd) {
            setUploadCache(eventsPath, cached);
            return new Map(cached.uploads);
          }
          startOffset = cached.completeEnd;
          uploads = new Map(cached.uploads);
        }
      }

      const { completeEnd, trailing } = await scanJsonlRecords(
        file,
        (record) => extractUserUploadsFromRecord(record, sessionId, uploads),
        { start: startOffset, end: fileStat.size },
      );

      const newTailStart = Math.max(0, completeEnd - FINGERPRINT_BYTES);
      const newTailHash = await hashFileSlice(file, newTailStart, completeEnd - newTailStart);
      const completeUploads = new Map(uploads);
      setUploadCache(eventsPath, {
        completeEnd,
        headHash,
        tailHash: newTailHash,
        uploads: completeUploads,
      });

      if (trailing) extractUserUploadsFromRecord(trailing.record, sessionId, uploads);
      return uploads;
    } catch {
      return new Map<string, UserUploadRef>();
    } finally {
      await file?.close().catch(() => {});
    }
  });

  inFlightUploadScans.set(eventsPath, promise);
  try {
    return await promise;
  } finally {
    if (inFlightUploadScans.get(eventsPath) === promise) {
      inFlightUploadScans.delete(eventsPath);
    }
  }
}

async function listOutboundItems(
  copilotHome: string,
  sessionId: string,
): Promise<SessionAttachmentItem[]> {
  const dirPath = getOutboundAttachmentDir(copilotHome, sessionId);
  const entries = await readSafeDirents(dirPath);
  if (entries.length === 0) return [];
  let realDir: string;
  try {
    realDir = await realpath(dirPath);
  } catch {
    return [];
  }
  const encodedSession = encodeURIComponent(sessionId);
  const results = await Promise.all(entries.map(async (entry): Promise<SessionAttachmentItem | null> => {
    if (entry.isDirectory()) return null;
    const resolved = await resolveSafeDirectFile(realDir, dirPath, entry.name);
    if (!resolved) return null;
    const name = basename(resolved.filePath);
    const mimeType = inferOutboundAttachmentMimeType(name);
    const encodedName = encodeURIComponent(name);
    const url = `/api/sessions/${encodedSession}/attachments/${encodedName}`;
    return {
      id: `outbound:${name}`,
      source: "outbound",
      origin: "assistant",
      title: name,
      name,
      mimeType,
      size: resolved.size,
      kind: inferAttachmentKind(name, mimeType),
      url,
      downloadUrl: `${url}?download`,
      createdAt: resolved.mtimeIso,
    };
  }));
  return results.filter((item): item is SessionAttachmentItem => item !== null);
}

async function listVisualItems(
  copilotHome: string,
  sessionId: string,
): Promise<SessionAttachmentItem[]> {
  const dirPath = getVisualsDir(copilotHome, sessionId);
  const entries = await readSafeDirents(dirPath);
  if (entries.length === 0) return [];
  let realDir: string;
  try {
    realDir = await realpath(dirPath);
  } catch {
    return [];
  }
  const encodedSession = encodeURIComponent(sessionId);
  const metaEntries = entries.filter((entry) => !entry.isDirectory() && entry.name.endsWith(".meta.json"));
  const results = await Promise.all(metaEntries.map(async (entry): Promise<SessionAttachmentItem | null> => {
    const artifactId = entry.name.slice(0, -".meta.json".length);
    if (!isCanonicalArtifactId(artifactId)) return null;
    const metaResolved = await resolveSafeDirectFile(realDir, dirPath, entry.name);
    if (!metaResolved) return null;

    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(metaResolved.filePath, "utf8"));
    } catch {
      return null;
    }
    if (!isRecord(raw)) return null;
    const meta = raw as Partial<VisualArtifactMeta>;
    const ext = typeof meta.ext === "string" ? safeDirectName(meta.ext) : null;
    if (!ext || !/^[a-z0-9]+(?:\.[a-z0-9]+)*$/i.test(ext)) return null;
    const assetResolved = await resolveSafeDirectFile(realDir, dirPath, `${artifactId}.${ext}`);
    if (!assetResolved) return null;

    const visualKind: SessionVisualKind =
      meta.kind === "mermaid" || meta.kind === "vega-lite" || meta.kind === "html"
        ? meta.kind
        : "image";
    const displayName = typeof meta.displayName === "string" && meta.displayName.trim()
      ? meta.displayName.trim()
      : `${artifactId}.${ext}`;
    const title = typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : displayName;
    const mimeType = typeof meta.mimeType === "string" && meta.mimeType.trim()
      ? meta.mimeType.trim()
      : inferOutboundAttachmentMimeType(displayName);
    const createdAt = typeof meta.createdAt === "string" && Number.isFinite(Date.parse(meta.createdAt))
      ? meta.createdAt
      : assetResolved.mtimeIso;
    const encodedArtifact = encodeURIComponent(artifactId);
    const url = `/api/sessions/${encodedSession}/visuals/${encodedArtifact}`;
    return {
      id: `visual:${artifactId}`,
      source: "visual",
      origin: "assistant",
      title,
      name: displayName,
      mimeType,
      size: typeof meta.size === "number" && Number.isFinite(meta.size) ? meta.size : assetResolved.size,
      kind: visualKindToAttachmentKind(visualKind),
      url,
      downloadUrl: `${url}/download`,
      createdAt,
      visualKind,
      artifactId,
      ...(typeof meta.caption === "string" && meta.caption.trim() ? { caption: meta.caption.trim() } : {}),
      ...(typeof meta.altText === "string" && meta.altText.trim() ? { altText: meta.altText.trim() } : {}),
    };
  }));
  return results.filter((item): item is SessionAttachmentItem => item !== null);
}

async function listGeneratedImageItems(
  copilotHome: string,
  sessionId: string,
): Promise<SessionAttachmentItem[]> {
  const dirPath = getSessionGeneratedImagesDir(copilotHome, sessionId);
  const entries = await readSafeDirents(dirPath);
  if (entries.length === 0) return [];
  let realDir: string;
  try {
    realDir = await realpath(dirPath);
  } catch {
    return [];
  }
  const encodedSession = encodeURIComponent(sessionId);
  const results = await Promise.all(entries.map(async (entry): Promise<SessionAttachmentItem | null> => {
    if (entry.isDirectory()) return null;
    const mimeType = inferOutboundAttachmentMimeType(entry.name);
    if (!isInlineRenderableAttachment(mimeType)) return null;
    const resolved = await resolveSafeDirectFile(realDir, dirPath, entry.name);
    if (!resolved) return null;
    const name = basename(resolved.filePath);
    const encodedName = encodeURIComponent(name);
    const url = `/api/sessions/${encodedSession}/images/${encodedName}`;
    return {
      id: `generated:${name}`,
      source: "generated",
      origin: "assistant",
      title: name,
      name,
      mimeType,
      size: resolved.size,
      kind: "image",
      url,
      downloadUrl: `${url}?download`,
      createdAt: resolved.mtimeIso,
    };
  }));
  return results.filter((item): item is SessionAttachmentItem => item !== null);
}

async function listUserUploadItems(
  copilotHome: string,
  sessionId: string,
): Promise<SessionAttachmentItem[]> {
  const filesDir = getSessionFilesDir(copilotHome, sessionId);
  const entries = await readSafeDirents(filesDir);
  const directFiles = entries.filter((entry) => !entry.isDirectory());
  if (directFiles.length === 0) return [];

  let realDir: string;
  try {
    realDir = await realpath(filesDir);
  } catch {
    return [];
  }

  const eventsPath = join(copilotHome, "session-state", sessionId, "events.jsonl");
  const referenced = await scanUserUploadsFromEvents(eventsPath, sessionId);
  if (referenced.size === 0) return [];

  const presentNames = new Set(directFiles.map((entry) => entry.name));
  const encodedSession = encodeURIComponent(sessionId);
  const results = await Promise.all([...referenced.values()].map(async (ref): Promise<SessionAttachmentItem | null> => {
    if (!presentNames.has(ref.fileName)) return null;
    const resolved = await resolveSafeDirectFile(realDir, filesDir, ref.fileName);
    if (!resolved) return null;
    const name = basename(resolved.filePath);
    const mimeType = ref.mimeType || inferOutboundAttachmentMimeType(name);
    const encodedName = encodeURIComponent(name);
    const url = `/api/sessions/${encodedSession}/files/${encodedName}`;
    const createdAt = ref.createdAt && Number.isFinite(Date.parse(ref.createdAt))
      ? ref.createdAt
      : resolved.mtimeIso;
    return {
      id: `upload:${name}`,
      source: "upload",
      origin: "user",
      title: name,
      name,
      mimeType,
      size: resolved.size,
      kind: inferAttachmentKind(name, mimeType),
      url,
      downloadUrl: `${url}?download`,
      createdAt,
      ...(ref.sourceEventId ? { sourceEventId: ref.sourceEventId } : {}),
    };
  }));
  return results.filter((item): item is SessionAttachmentItem => item !== null);
}

/** Lists attachments, visuals, generated images and user uploads for a session, newest first. */
export async function listSessionAttachments(
  copilotHome: string,
  sessionId: string,
): Promise<SessionAttachmentsResponse> {
  if (!isCanonicalSessionId(sessionId)) {
    return { sessionId, items: [], counts: { total: 0, assistant: 0, user: 0 } };
  }

  const [outbound, visuals, generated, uploads] = await Promise.all([
    listOutboundItems(copilotHome, sessionId),
    listVisualItems(copilotHome, sessionId),
    listGeneratedImageItems(copilotHome, sessionId),
    listUserUploadItems(copilotHome, sessionId),
  ]);

  const items = [...outbound, ...visuals, ...generated, ...uploads].sort((left, right) => {
    const rightMs = Date.parse(right.createdAt);
    const leftMs = Date.parse(left.createdAt);
    const diff = (Number.isFinite(rightMs) ? rightMs : 0) - (Number.isFinite(leftMs) ? leftMs : 0);
    if (diff !== 0) return diff;
    return left.id.localeCompare(right.id);
  });

  const userCount = uploads.length;
  const assistantCount = items.length - userCount;
  return {
    sessionId,
    items,
    counts: {
      total: items.length,
      assistant: assistantCount,
      user: userCount,
    },
  };
}
