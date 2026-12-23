import { isRecord } from "../shared/is-record.js";
import { readJsonlLines } from "./jsonl-lines.js";
import { getSdkAgentId } from "./sdk-event-identity.js";

type ImageRecord =
  | { kind: "images"; id?: string; count: number }
  | { kind: "compaction-start"; id?: string }
  | { kind: "compaction-end"; id?: string; success: boolean }
  | { kind: "context-cleared"; id?: string };

export interface ImageCountState {
  /** Images in the main agent's conversation. */
  count: number;
  compactionsInFlight: number;
  countAtCompactionStart?: number;
}

const EMPTY_STATE: ImageCountState = Object.freeze({ count: 0, compactionsInFlight: 0 });

const FIRST_IMAGE_HINT = 40;
const IMAGE_HINT_INTERVAL = 25;

/** Advice about the runtime's image limit, which rewrites the cached conversation once passed. */
export function imageCountHint(count: number): string {
  return [
    "<bridge_notice>",
    `This chat now holds about ${count} images; above 50, the runtime drops the oldest ones ` +
      "and has to reprocess the whole conversation, which is slow and expensive.",
    "For further batches of images, you can launch a sub-agent with the absolute file paths " +
      "and ask for its findings; still view an image here when you need to judge it yourself.",
    "</bridge_notice>",
  ].join("\n");
}

/** Sub-agents keep their own conversation; their events carry an agent id or parent tool call. */
function isMainAgentEvent(event: unknown): boolean {
  if (!event || typeof event !== "object" || getSdkAgentId(event)) return false;
  return typeof (event as { data?: { parentToolCallId?: unknown } }).data?.parentToolCallId !== "string";
}

/** Live events carry base64 `data`; events.jsonl keeps only the decoded `byteLength`. */
function hasContent(item: Record<string, unknown>): boolean {
  if (typeof item.data === "string") return item.data.length > 0;
  return typeof item.byteLength === "number" && item.byteLength > 0;
}

function isImageAttachment(item: Record<string, unknown>): boolean {
  return item.type === "blob" && typeof item.mimeType === "string"
    && item.mimeType.trim().toLowerCase().startsWith("image/");
}

function countImages(items: unknown, isImage: (item: Record<string, unknown>) => boolean): number {
  if (!Array.isArray(items)) return 0;
  return items.filter((item) => isRecord(item) && isImage(item) && hasContent(item)).length;
}

type ImageEventData = {
  result?: { binaryResultsForLlm?: unknown };
  attachments?: unknown;
  success?: unknown;
};

function toRecord(event: unknown): ImageRecord | undefined {
  if (!isMainAgentEvent(event)) return undefined;
  const { type, id: rawId, data } = event as { type?: unknown; id?: unknown; data?: ImageEventData };
  const id = typeof rawId === "string" ? rawId : undefined;
  switch (type) {
    case "tool.execution_complete": {
      const count = countImages(data?.result?.binaryResultsForLlm, (item) => item.type === "image");
      return count > 0 ? { kind: "images", id, count } : undefined;
    }
    case "user.message": {
      const count = countImages(data?.attachments, isImageAttachment);
      return count > 0 ? { kind: "images", id, count } : undefined;
    }
    case "session.compaction_start":
      return { kind: "compaction-start", id };
    case "session.compaction_complete":
      return { kind: "compaction-end", id, success: data?.success === true };
    case "session.context_cleared":
      return { kind: "context-cleared", id };
    default:
      return undefined;
  }
}

function applyRecord(state: ImageCountState, record: ImageRecord): ImageCountState {
  switch (record.kind) {
    case "images":
      return { ...state, count: state.count + record.count };
    case "compaction-start":
      return {
        ...state,
        compactionsInFlight: state.compactionsInFlight + 1,
        // With overlapping compactions only the first one's starting point is known to be removed.
        countAtCompactionStart: state.compactionsInFlight === 0 ? state.count : state.countAtCompactionStart,
      };
    case "compaction-end": {
      const compactionsInFlight = Math.max(0, state.compactionsInFlight - 1);
      const removed = record.success ? state.countAtCompactionStart ?? 0 : 0;
      const keepStart = !record.success && compactionsInFlight > 0;
      return {
        compactionsInFlight,
        count: Math.max(0, state.count - removed),
        countAtCompactionStart: keepStart ? state.countAtCompactionStart : undefined,
      };
    }
    case "context-cleared":
      return { ...state, count: 0, countAtCompactionStart: undefined };
  }
}

const RELEVANT_TYPES = [
  "tool.execution_complete", "user.message", "session.compaction_start", "session.compaction_complete",
  "session.context_cleared",
].map((type) => `"${type}"`);

/** Rebuilds the count from events.jsonl without parsing the large image-asset lines. */
export async function readImageCountFromEvents(eventsPath: string): Promise<{ state: ImageCountState; eventIds: Set<string> }> {
  let state = EMPTY_STATE;
  const eventIds = new Set<string>();
  try {
    for await (const line of readJsonlLines(eventsPath)) {
      const head = line.slice(0, 200);
      if (head.includes("\"session.binary_asset\"") || !RELEVANT_TYPES.some((type) => head.includes(type))) continue;
      let record: ImageRecord | undefined;
      try { record = toRecord(JSON.parse(line)); } catch { continue; }
      if (!record) continue;
      state = applyRecord(state, record);
      if (record.id) eventIds.add(record.id);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  // A compaction that started before the runtime last stopped never finished.
  return { state: { count: state.count, compactionsInFlight: 0 }, eventIds };
}

interface Entry {
  /** The session handle being tracked; events from any other handle are ignored. */
  session: object;
  state: ImageCountState;
  loading: boolean;
  queued: ImageRecord[];
  /** Images counted by tool hooks, which run before the events that `state` is built from. */
  projectedImages: number;
  lastHint: number;
}

/** The latest count at or below `count` that is worth a hint: 40, 65, 90 and so on. */
function hintThreshold(count: number): number {
  if (count < FIRST_IMAGE_HINT) return 0;
  return count - ((count - FIRST_IMAGE_HINT) % IMAGE_HINT_INTERVAL);
}

/** Counts each chat's images and advises the agent before the runtime starts dropping them. */
export class ImageHintTracker {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly getEventsPath: (sessionId: string) => string) {}

  /** Tracks a session handle that was just cached; resolves once its images are counted. */
  async attach(sessionId: string, session: object): Promise<void> {
    if (this.entries.get(sessionId)?.session !== session) await this.load(sessionId, session);
  }

  detach(sessionId: string, session: object): void {
    if (this.entries.get(sessionId)?.session === session) this.entries.delete(sessionId);
  }

  /** Recounts after persisted history was cut back by an undo. */
  async reload(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (entry) await this.load(sessionId, entry.session);
  }

  /** Advice for a tool result that adds images, once each time their count passes a threshold. */
  imageHint(sessionId: string, addedImages: number): string | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.loading || addedImages <= 0) return undefined;
    entry.projectedImages = Math.max(entry.projectedImages, entry.state.count) + addedImages;
    const threshold = hintThreshold(entry.projectedImages);
    if (threshold <= entry.lastHint) return undefined;
    entry.lastHint = threshold;
    return imageCountHint(entry.projectedImages);
  }

  observe(sessionId: string, session: object, event: unknown): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.session !== session) return;
    const record = toRecord(event);
    if (!record) return;
    if (entry.loading) entry.queued.push(record);
    else this.apply(entry, record);
  }

  private apply(entry: Entry, record: ImageRecord): void {
    const before = entry.state.count;
    entry.state = applyRecord(entry.state, record);
    if (entry.state.count >= before) return;
    entry.projectedImages = entry.state.count;
    entry.lastHint = hintThreshold(entry.state.count);
  }

  private async load(sessionId: string, session: object): Promise<void> {
    const entry: Entry = { session, state: EMPTY_STATE, loading: true, queued: [], projectedImages: 0, lastHint: 0 };
    this.entries.set(sessionId, entry);
    let replay: Awaited<ReturnType<typeof readImageCountFromEvents>> = { state: EMPTY_STATE, eventIds: new Set() };
    try {
      replay = await readImageCountFromEvents(this.getEventsPath(sessionId));
    } catch (error) {
      console.warn(`[image-hints] [${sessionId.slice(0, 8)}] Could not read session events:`, error instanceof Error ? error.message : error);
    }
    if (this.entries.get(sessionId) !== entry) return;
    entry.state = replay.state;
    // Events that arrived during the read may also have been written before it reached them.
    for (const record of entry.queued) {
      if (!record.id || !replay.eventIds.has(record.id)) entry.state = applyRecord(entry.state, record);
    }
    entry.queued = [];
    // A reopened chat already has the hints it was given before.
    entry.lastHint = hintThreshold(entry.state.count);
    entry.loading = false;
  }
}
