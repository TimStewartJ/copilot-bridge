import {
  getSdkEventId,
  isSdkUserAuthoredMessage,
} from "./sdk-event-identity.js";
import { isAgentOwnedEvent } from "./agent-event-ownership.js";

import type { Coordination } from "../shared/coordination.js";
import { readCoordination } from "./peer-message.js";

export interface SearchableMessage {
  sourceEventId: string;
  role: "user" | "assistant" | "agent" | "automation";
  coordination?: Coordination;
  timestamp?: string;
  content: string;
}

export function projectSearchableMessage(event: unknown): SearchableMessage | null {
  if (!event || typeof event !== "object") return null;
  const record = event as Record<string, unknown>;
  const data = record.data && typeof record.data === "object" && !Array.isArray(record.data)
    ? record.data as Record<string, unknown>
    : undefined;
  const sourceEventId = getSdkEventId(event);
  if (!sourceEventId || !data) return null;
  const traffic = readCoordination(event);
  if (traffic) return {
    sourceEventId, ...traffic,
    role: traffic.coordination.sender.kind === "automation" ? "automation" : "agent",
    ...(typeof record.timestamp === "string" ? { timestamp: record.timestamp } : {}),
  };

  if (record.type === "user.message" && isSdkUserAuthoredMessage(event)) {
    const content = typeof data.content === "string"
      ? data.content
      : typeof data.prompt === "string"
        ? data.prompt
        : "";
    if (!content.trim()) return null;
    const timestamp = typeof data.timestamp === "string"
      ? data.timestamp
      : typeof record.timestamp === "string"
        ? record.timestamp
        : undefined;
    return { sourceEventId, role: "user", ...(timestamp ? { timestamp } : {}), content };
  }

  if (
    record.type === "assistant.message"
    && !isAgentOwnedEvent(event)
    && typeof data.content === "string"
    && data.content.trim()
  ) {
    const timestamp = typeof data.timestamp === "string"
      ? data.timestamp
      : typeof record.timestamp === "string"
        ? record.timestamp
        : undefined;
    return {
      sourceEventId,
      role: "assistant",
      ...(timestamp ? { timestamp } : {}),
      content: data.content,
    };
  }
  return null;
}
