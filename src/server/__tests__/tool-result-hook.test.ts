import { describe, expect, it, vi } from "vitest";
import type { AgentMode } from "../../shared/send-mode.js";
import { COMPLETION_OUTSIDE_AUTOPILOT, createToolResultHook } from "../tool-result-hook.js";

const OWNER = "session-1";

function call(toolName: string, extra: Record<string, unknown> = {}) {
  return {
    sessionId: OWNER, timestamp: new Date(0), workingDirectory: "/work", toolCallId: "call-1", toolName, toolArgs: {},
    toolResult: { textResultForLlm: "done", resultType: "success" as const },
    ...extra,
  };
}
const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };

describe("tool result hook", () => {
  it.each<[AgentMode | undefined, Record<string, unknown>, boolean]>([
    ["interactive", {}, true],
    ["autopilot", {}, false],
    [undefined, {}, false],
    ["interactive", { agentId: "helper" }, false],
  ])("explains a completion call outside Autopilot (mode %s, %j)", async (mode, extra, explained) => {
    const hook = createToolResultHook({ getAgentMode: () => mode });
    const output = await hook(call("task_complete", extra), { sessionId: OWNER });
    expect(output?.modifiedResult?.textResultForLlm).toBe(explained ? COMPLETION_OUTSIDE_AUTOPILOT : undefined);
  });

  it("adds both kinds of context to a chat's own image result, and none to a sub-agent's", async () => {
    const imageHint = vi.fn((_id: string, added: number) => `${added} images`);
    const hook = createToolResultHook({ nextPersistentContext: () => "deadline", imageHint });
    const toolResult = { textResultForLlm: "viewed", resultType: "success" as const, binaryResultsForLlm: [image, image] };

    expect(await hook(call("view", { toolResult }), { sessionId: OWNER }))
      .toEqual({ additionalContext: "deadline\n\n2 images" });
    expect(await hook(call("view", { toolResult, agentId: "helper" }), { sessionId: OWNER })).toBeUndefined();
    expect(imageHint).toHaveBeenCalledOnce();
  });
});
