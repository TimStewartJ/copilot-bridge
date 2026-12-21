import { isAutopilot, type SendMode } from "../../shared/send-mode.js";
import type { SessionHoldReason } from "../api";

export type LiveRunPhase =
  | "idle"
  | "creating"
  | "submitting"
  | "reconnecting"
  | "compacting"
  | "thinking"
  | "working"
  | "responding";

export interface LiveRunPhaseInput {
  creating: boolean;
  isStreaming: boolean;
  streamStatus: "idle" | "sending" | "thinking" | "streaming";
  pendingOrigin: "message" | "reconnect" | null;
  runMode?: SendMode;
  streamingContent: string;
  activeTrackCount: number;
  intentText: string;
  hadVisibleOutput: boolean;
  compacting?: boolean;
  hold?: SessionHoldReason | null;
  pendingCompactSend?: boolean;
}

export interface LiveRunHeaderState {
  phase: Exclude<LiveRunPhase, "idle">;
  label: string;
  title: string;
  detail: string;
  tone: "creating" | "sending" | "thinking";
}

export function deriveLiveRunHeaderState(input: LiveRunPhaseInput): LiveRunHeaderState | null {
  const autopilot = isAutopilot(input.runMode);
  if (input.creating && !input.isStreaming) {
    return {
      phase: "creating",
      label: "Creating",
      title: "Starting a new chat session",
      detail: "We're creating the session before the assistant can begin responding.",
      tone: "creating",
    };
  }

  if (input.pendingCompactSend && !input.isStreaming) {
    return {
      phase: "compacting",
      label: "Compacting context",
      title: "Compacting context",
      detail: "Compacting context before sending your message.",
      tone: "thinking",
    };
  }

  if (!input.isStreaming) return null;

  if (input.streamStatus === "sending") {
    if (input.pendingOrigin === "reconnect") {
      return {
        phase: "reconnecting",
        label: "Reconnecting",
        title: "Reopening the live response stream",
        detail: "Reconnecting to the busy session's live updates.",
        tone: "sending",
      };
    }
    if (autopilot) {
      return {
        phase: "submitting",
        label: "Autopilot",
        title: "Starting autopilot run",
        detail: "Continues until done, stopped, failed, or out of limits.",
        tone: "sending",
      };
    }
    return {
      phase: "submitting",
      label: "Sending",
      title: "Handing off your message",
      detail: "The session has your prompt and is opening the response stream.",
      tone: "sending",
    };
  }

  if (input.streamingContent) {
    return {
      phase: "responding",
      label: autopilot ? "Autopilot" : "Responding",
      title: input.intentText || (autopilot ? "Autopilot responding" : "Streaming response"),
      detail: input.activeTrackCount > 0
        ? `${input.activeTrackCount} track${input.activeTrackCount === 1 ? "" : "s"} still running in parallel.`
        : autopilot
          ? "Copilot is streaming visible text and may continue into the next step."
          : "The assistant is streaming visible text.",
      tone: "thinking",
    };
  }

  if (input.hold === "context-compact" || input.compacting) {
    return {
      phase: "compacting",
      label: "Compacting context",
      title: "Compacting context",
      detail: "Summarizing earlier conversation before continuing.",
      tone: "thinking",
    };
  }

  if (input.hold === "context-handoff") {
    return {
      phase: "compacting",
      label: "Summarizing for new chat",
      title: "Summarizing for new chat",
      detail: "Summarizing this conversation for the new chat.",
      tone: "thinking",
    };
  }

  if (input.hold === "image-compaction") {
    return {
      phase: "compacting",
      label: "Summarizing images",
      title: "Summarizing images in this chat",
      detail: "Compacting earlier images before continuing.",
      tone: "thinking",
    };
  }

  if (input.activeTrackCount > 0) {
    return {
      phase: "working",
      label: autopilot ? "Autopilot" : "Working",
      title: input.activeTrackCount > 1
        ? `${input.activeTrackCount} parallel tracks running`
        : "1 track running",
      detail: input.intentText
        ? `${input.intentText}. Tools and subagents are actively working.`
        : autopilot
          ? "Copilot is continuing through tool work on its own."
          : "Tools and subagents are actively working.",
      tone: "thinking",
    };
  }

  return {
    phase: "thinking",
    label: autopilot ? "Autopilot" : "Thinking",
    title: input.intentText || (
      input.hadVisibleOutput
        ? "Waiting for the next update"
        : autopilot
          ? "Autopilot running"
          : "Waiting for the first response"
    ),
    detail: input.hadVisibleOutput
      ? "Still running, with nothing visible right now."
      : autopilot
        ? "Copilot is working before any text or tool activity is visible."
        : "The assistant is working before any text or tool activity is visible.",
    tone: "thinking",
  };
}
