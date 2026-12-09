import { describe, expect, it, vi } from "vitest";
import { approveAll, CopilotClient, type CreateSessionOptions } from "@microsoft/copilot-sdk";
import { buildCopilotClientOptions } from "../copilot-client-options.js";

describe("Copilot SDK native session contracts", () => {
  it("forwards Bridge session options to the runtime on create and resume", async () => {
    const client = new CopilotClient(buildCopilotClientOptions());
    const sendRequest = vi.fn(async (method: string, params: { sessionId?: string }) =>
      method === "session.create" || method === "session.resume" ? { sessionId: params.sessionId } : {});
    (client as unknown as { connection: unknown }).connection = { sendRequest };
    const config = {
      permissions: { onRequest: approveAll },
      tools: {
        definitions: [{ name: "bridge_tool", description: "Bridge tool", parameters: { type: "object" }, defer: "auto", handler: async () => "ok" }],
        search: { enabled: false },
      },
      github: { mcp: { additionalTools: ["web_search"] } },
      interaction: { askUserVariant: "elicitation" },
    } satisfies CreateSessionOptions;

    const session = await client.createSession(config);
    await client.resumeSession(session.sessionId, config);

    for (const method of ["session.create", "session.resume"]) {
      const params = sendRequest.mock.calls.find(([name]) => name === method)?.[1];
      expect(params, method).toMatchObject({
        tools: { definitions: [expect.objectContaining({ name: "bridge_tool", defer: "auto" })], search: { enabled: false } },
        github: { mcp: { additionalTools: ["web_search"] } },
        interaction: { askUserVariant: "elicitation" },
      });
    }
  });
});
