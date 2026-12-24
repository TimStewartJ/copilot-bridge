import { createHash } from "node:crypto";
import { stat, type FileHandle } from "node:fs/promises";
import { scanJsonlRecords, withoutCarriageReturn } from "./jsonl-lines.js";
import { projectSearchableMessage, type SearchableMessage } from "./search-message-projection.js";

const SEGMENT_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 4096;

export interface LogFingerprint {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

/** How far a log was read, and what its last bytes were, to tell growth from a rewrite. */
export interface LogPosition {
  position: number;
  tailLength: number;
  tailDigest: string;
}

export interface LogSegment extends LogPosition {
  messages: SearchableMessage[];
}

export function isMissingFile(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function readLogFingerprint(path: string): Promise<LogFingerprint | null> {
  try {
    const { size, mtimeMs, ctimeMs, ino } = await stat(path);
    return { size, mtimeMs, ctimeMs, ino };
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

async function digestBefore(file: FileHandle, position: number, length: number): Promise<string> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, position - length + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return createHash("sha256").update(buffer.subarray(0, filled)).digest("hex");
}

export async function readLogPosition(file: FileHandle, position: number): Promise<LogPosition> {
  const tailLength = Math.min(position, TAIL_BYTES);
  return { position, tailLength, tailDigest: await digestBefore(file, position, tailLength) };
}

/** Whether what was read before is still there, so that only later bytes are new. */
export async function continuesFrom(file: FileHandle, previous: LogPosition): Promise<boolean> {
  return await digestBefore(file, previous.position, previous.tailLength) === previous.tailDigest;
}

/** Searchable messages from `start` to `end`, in segments that each end after a complete record. */
export async function* readLogSegments(file: FileHandle, start: number, end: number): AsyncGenerator<LogSegment> {
  let position = start;
  let segmentBytes = SEGMENT_BYTES;
  while (position < end) {
    const segmentEnd = Math.min(end, position + segmentBytes);
    const messages: SearchableMessage[] = [];
    const project = (record: Buffer, offset: number) => {
      const line = withoutCarriageReturn(record).toString("utf8");
      if (!line.trim()) return;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch (error) {
        throw new Error(`malformed event JSON at byte ${offset}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const message = projectSearchableMessage(event);
      if (message) messages.push(message);
    };
    const { completeEnd, trailing } = await scanJsonlRecords(file, project, { start: position, end: segmentEnd });
    let next = completeEnd;
    if (segmentEnd === end && trailing) {
      try {
        project(trailing.record, trailing.offset);
        next = trailing.offset + trailing.record.length;
      } catch {
        // The last line is still being written; the log changes again when it is complete.
      }
    } else if (completeEnd === position) {
      if (!trailing) return;
      segmentBytes *= 2;
      continue;
    }
    if (next > position) yield { messages, ...await readLogPosition(file, next) };
    if (segmentEnd === end) return;
    position = next;
    segmentBytes = SEGMENT_BYTES;
  }
}
