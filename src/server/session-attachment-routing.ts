import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isPathAtOrUnder } from "./path-utils.js";

export type StartWorkAttachment =
  | { type: "blob"; data: string; mimeType: string; displayName?: string }
  | { type: "uploaded"; displayName: string; mimeType: string };

export type RoutedSdkAttachment = { type: string; [k: string]: unknown };

export interface AttachmentRoutingDeps {
  copilotHome?: string;
  logger?: Pick<Console, "log" | "warn">;
}

/** Generate a unique filename in dir, appending (1), (2) etc. if needed */
export function deduplicateFilename(dir: string, name: string): string {
  // Sanitize: use basename to strip directory components, then remove any remaining traversal
  const safe = basename(name).replace(/\.\./g, "_") || "attachment";
  if (!existsSync(join(dir, safe))) return safe;
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  let i = 1;
  while (existsSync(join(dir, `${stem} (${i})${ext}`))) i++;
  return `${stem} (${i})${ext}`;
}

/** A file a message carried, as saved in the session's files/ folder. */
export interface SavedSessionAttachment {
  type: "uploaded";
  displayName: string;
  mimeType: string;
  size?: number;
}

/** A saved image attachment's name and absolute disk path for view or sub-agent handoff. */
export interface SavedImageAttachment {
  displayName: string;
  path: string;
}

export interface PersistedSessionAttachments {
  /** What the SDK is given. */
  routed: RoutedSdkAttachment[] | undefined;
  /** Files kept on disk under their saved names, so the message can be shown or sent again. */
  saved: SavedSessionAttachment[];
  /** Uploaded images saved on disk, keyed by their validated absolute path. */
  imageFiles: SavedImageAttachment[];
}

/** Formats saved image paths as a model-only block; JSON escaping prevents tag breakout. */
export function formatImageAttachmentPathsBlock(
  imageFiles: readonly SavedImageAttachment[] | undefined,
): string | undefined {
  if (!imageFiles?.length) return undefined;
  return [
    "<bridge_attachments>",
    "Copilot Bridge saved the attached image(s) on disk; the user did not type this block. Pass a path to view or a sub-agent task prompt when needed; do not quote local paths in your reply.",
    ...imageFiles.map((file) => JSON.stringify({ displayName: file.displayName, path: file.path }).replaceAll("<", "\\u003c")),
    "</bridge_attachments>",
  ].join("\n");
}

/** Saves blobs to files/; non-images become path-based `file` attachments, images stay blobs. */
export function persistAndRouteAttachments(
  sessionId: string,
  attachments?: StartWorkAttachment[],
  deps: AttachmentRoutingDeps = {},
): RoutedSdkAttachment[] | undefined {
  return persistSessionAttachments(sessionId, attachments, deps).routed;
}

export function persistSessionAttachments(
  sessionId: string,
  attachments?: StartWorkAttachment[],
  deps: AttachmentRoutingDeps = {},
): PersistedSessionAttachments {
  if (!attachments?.length) return { routed: undefined, saved: [], imageFiles: [] };

  const logger = deps.logger ?? console;
  const copilotHome = deps.copilotHome ?? join(homedir(), ".copilot");
  const filesDir = join(copilotHome, "session-state", sessionId, "files");
  mkdirSync(filesDir, { recursive: true });

  const result: RoutedSdkAttachment[] = [];
  const saved: SavedSessionAttachment[] = [];
  const imageFiles: SavedImageAttachment[] = [];
  for (const att of attachments) {
    if (att.type === "uploaded") {
      // File already on disk from multipart upload
      const safeName = basename(att.displayName).replace(/\.\./g, "_") || "attachment";
      const filePath = join(filesDir, safeName);
      if (!isPathAtOrUnder(filesDir, filePath)) {
        logger.warn(`[sdk] [${sessionId.slice(0, 8)}] Skipping uploaded attachment with unsafe name: ${att.displayName}`);
        continue;
      }
      if (!existsSync(filePath)) {
        logger.warn(`[sdk] [${sessionId.slice(0, 8)}] Uploaded file not found: ${safeName}`);
        continue;
      }
      if (att.mimeType.startsWith("image/")) {
        // Images: read and convert to blob so the model sees them visually
        const bytes = readFileSync(filePath);
        result.push({ type: "blob", data: bytes.toString("base64"), mimeType: att.mimeType, displayName: safeName });
        saved.push({ type: "uploaded", displayName: safeName, mimeType: att.mimeType, size: bytes.length });
        imageFiles.push({ displayName: safeName, path: filePath });
      } else {
        result.push({ type: "file", path: filePath, displayName: safeName });
        saved.push({ type: "uploaded", displayName: safeName, mimeType: att.mimeType });
      }
      logger.log(`[sdk] [${sessionId.slice(0, 8)}] Resolved uploaded attachment: ${safeName} (${att.mimeType})`);
    } else {
      // Legacy blob path: decode base64 and save to disk
      const safeName = deduplicateFilename(filesDir, att.displayName ?? "attachment");
      const filePath = join(filesDir, safeName);
      if (!isPathAtOrUnder(filesDir, filePath)) {
        logger.warn(`[sdk] [${sessionId.slice(0, 8)}] Skipping attachment with unsafe name: ${att.displayName}`);
        continue;
      }
      const bytes = Buffer.from(att.data, "base64");
      writeFileSync(filePath, bytes);
      saved.push({ type: "uploaded", displayName: safeName, mimeType: att.mimeType, size: bytes.length });

      if (att.mimeType.startsWith("image/")) {
        // Named as saved: history shows a sent image from the session's copy by this name.
        result.push({ ...att, displayName: safeName });
        imageFiles.push({ displayName: safeName, path: filePath });
      } else {
        result.push({ type: "file", path: filePath, displayName: safeName });
      }
      logger.log(`[sdk] [${sessionId.slice(0, 8)}] Saved attachment: ${safeName} (${att.mimeType})`);
    }
  }
  return { routed: result, saved, imageFiles };
}
