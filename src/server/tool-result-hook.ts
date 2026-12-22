import type { SessionHooks } from "@microsoft/copilot-sdk";
import type { AgentMode } from "../shared/send-mode.js";
import { compactImageResult } from "./compact-image-results.js";

type PostToolUse = NonNullable<SessionHooks["onPostToolUse"]>;
type HookInput = Parameters<PostToolUse>[0];

export interface ToolResultHookCallbacks {
  nextPersistentContext?(sessionId: string, toolCallId?: string): string | undefined;
  /** Advice due once a chat holds many images, counting the ones this result adds. */
  imageHint?(sessionId: string, addedImages: number): string | undefined;
  /** The mode of the chat's current turn, when the Bridge knows it. */
  getAgentMode?(sessionId: string): AgentMode | undefined;
}

/** The runtime's own reply says "Continue working", which makes the agent answer twice. */
export const COMPLETION_OUTSIDE_AUTOPILOT =
  "This chat is not in Autopilot, so task_complete did nothing and the user cannot see its summary. "
  + "If your visible reply already answers the user, end your turn without repeating it. "
  + "Otherwise finish any remaining work and give the user what they have not seen.";

export function isRootHook(input: Pick<HookInput, "sessionId" | "agentId" | "parentAgentId">, owner: string): boolean {
  return !input.agentId && !input.parentAgentId && input.sessionId === owner;
}

/** Runs after every successful tool call, before its result enters the conversation. */
export function createToolResultHook(callbacks: ToolResultHookCallbacks, previous?: PostToolUse): PostToolUse {
  return async (input, invocation) => {
    await previous?.(input, invocation);
    const owner = invocation.sessionId;
    const root = isRootHook(input, owner);
    if (input.toolName === "task_complete") {
      const mode = root ? callbacks.getAgentMode?.(owner) : undefined;
      if (!mode || mode === "autopilot") return;
      // A successful call would show the user a "Task complete" card beside the real reply.
      return { modifiedResult: { ...input.toolResult, resultType: "failure", textResultForLlm: COMPLETION_OUTSIDE_AUTOPILOT } };
    }
    const contexts: Array<string | undefined> = [];
    if (root) {
      if (input.toolCallId) contexts.push(callbacks.nextPersistentContext?.(owner, input.toolCallId));
      const images = input.toolResult?.binaryResultsForLlm?.filter((item) => item.type === "image").length ?? 0;
      if (images) contexts.push(callbacks.imageHint?.(owner, images));
    }
    const additionalContext = contexts.filter(Boolean).join("\n\n");
    const modifiedResult = await compactImageResult(input.toolName, input.toolResult);
    if (!additionalContext && !modifiedResult) return;
    return { ...(modifiedResult ? { modifiedResult } : {}), ...(additionalContext ? { additionalContext } : {}) };
  };
}
