import { open, stat } from "node:fs/promises";
import type { SessionEvent } from "@microsoft/copilot-sdk";
import { isRecord } from "../shared/is-record.js";
import { getParentToolCallId } from "./agent-event-ownership.js";
import { getSdkAgentId, getSdkEventId, isSdkPersistenceSessionError } from "./sdk-event-identity.js";

const MAX_TAIL_BYTES = 8 * 1024 * 1024;

/** After one of these the main agent cannot continue the run, whatever else is happening. */
const CONCLUSIVE_ENDING_TYPES = new Set(["session.error", "abort", "session.shutdown"]);

/** How events.jsonl says a run ended; whether it ended is `AgentSession.getActivity`'s call. */
export interface PersistedRunEnding {
  /** The main agent's ending event since the run started, when the log has one. */
  event?: SessionEvent;
  /** Error, abort or shutdown; not a turn end, as the runtime may start the next turn itself. */
  conclusive: boolean;
  /** The main agent's last reply since the run started. */
  assistantContent?: string;
  assistantSourceEventId?: string;
}

function getEventTimestampMs(event: Record<string, unknown>): number | undefined {
  const rawTimestamp = (isRecord(event.data) ? event.data.timestamp : undefined) ?? event.timestamp;
  if (typeof rawTimestamp !== "string") return undefined;
  const eventTime = Date.parse(rawTimestamp);
  return Number.isFinite(eventTime) ? eventTime : undefined;
}

async function readBoundedTail(eventsPath: string): Promise<string> {
  const fileStat = await stat(eventsPath);
  if (fileStat.size === 0) return "";
  const bytesToRead = Math.min(fileStat.size, MAX_TAIL_BYTES);
  const position = fileStat.size - bytesToRead;
  const buffer = Buffer.alloc(bytesToRead);
  const file = await open(eventsPath, "r");
  try {
    const { bytesRead } = await file.read(buffer, 0, bytesToRead, position);
    let content = buffer.subarray(0, bytesRead).toString("utf-8");
    if (position > 0) {
      const firstNewline = content.indexOf("\n");
      content = firstNewline >= 0 ? content.slice(firstNewline + 1) : "";
    }
    return content;
  } finally {
    await file.close();
  }
}

/** Skips events with an agentId: sub-agent turns and errors share the log but end no run. */
export async function readPersistedRunEnding(
  eventsPath: string,
  runStartedAt: number,
): Promise<PersistedRunEnding> {
  const ending: PersistedRunEnding = { conclusive: false };
  let raw: string;
  try {
    raw = await readBoundedTail(eventsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ending;
    throw error;
  }

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string" || getSdkAgentId(parsed)) continue;
    const eventTime = getEventTimestampMs(parsed);
    if (eventTime === undefined || eventTime < runStartedAt) continue;
    // events.jsonl is the runtime's own record of the session events it sent.
    const event = parsed as SessionEvent;

    if (event.type === "assistant.message") {
      // Runtimes that predate `agentId` mark a sub-agent's reply with its parent tool call.
      if (getParentToolCallId(event) || typeof event.data?.content !== "string") continue;
      ending.assistantContent = event.data.content;
      ending.assistantSourceEventId = getSdkEventId(event);
    } else if (ending.conclusive) {
      continue;
    } else if (CONCLUSIVE_ENDING_TYPES.has(event.type) && !isSdkPersistenceSessionError(event)) {
      ending.event = event;
      ending.conclusive = true;
    } else if (event.type === "assistant.turn_end") {
      ending.event = event;
    }
  }
  return ending;
}
