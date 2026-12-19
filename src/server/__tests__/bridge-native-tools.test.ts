import { describe, expect, it, vi } from "vitest";

import {
  convertBridgeToolResultToSdk,
  createNativeBridgeTools,
} from "../bridge-native-tools.js";
import { defineBridgeTool, defineSessionBridgeTool } from "../agent-tools-mcp/adapter.js";
import { toolFailure } from "../tool-results.js";
import type { BridgeToolDefinition } from "../agent-tools-mcp/server.js";

function createInvocation(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "session-1",
    toolCallId: "tool-call-1",
    toolName: "sample_tool",
    arguments: {},
    ...overrides,
  } as any;
}

describe("bridge-native-tools", () => {
  it("creates eager canonical SDK tools and preserves Bridge invocation context", async () => {
    const handler = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
    const definition: BridgeToolDefinition = {
      name: "sample_tool",
      description: "Sample tool",
      inputSchema: {
        type: "object",
        properties: {
          value: { type: "string" },
        },
      },
      handler,
    };

    const [tool] = createNativeBridgeTools([definition]);

    expect(tool).toMatchObject({
      name: "sample_tool",
      description: "Sample tool",
      parameters: definition.inputSchema,
      defer: "never",
      skipPermission: true,
    });

    await expect(tool.handler!({ value: "x" }, createInvocation()))
      .resolves.toMatchObject({
        textResultForLlm: "ok",
        resultType: "success",
      });
    expect(handler).toHaveBeenCalledWith(
      { value: "x" },
      expect.objectContaining({
        sessionId: "session-1",
        requestId: "tool-call-1",
        toolCallId: "tool-call-1",
      }),
    );
  });

  it("lets only the rarely used Bridge tools load on demand, and only when asked, and marks only read-only tools idempotent", () => {
    const expectedDeferral = {
      sample_tool: "never",
      docs_read: "never",
      action_add: "never",
      action_update: "never",
      browser_session_get_state: "never",
      docs_db_add: "never",
      docs_delete: "never",
      helm_brief: "never",
      helm_pins: "never",
      staging_cleanup: "never",
      tag_list: "never",
      task_create: "never",
      action_remove: "auto",
      docs_db_create: "auto",
      tag_create: "auto",
    };
    const definitions = Object.keys(expectedDeferral).map((name): BridgeToolDefinition => ({
      name, description: name, inputSchema: { type: "object", properties: {} }, handler: async () => "ok",
    }));
    const deferred = createNativeBridgeTools(definitions, { deferRarelyUsed: true });
    expect(Object.fromEntries(deferred.map((tool) => [tool.name, tool.defer]))).toEqual(expectedDeferral);

    const eager = createNativeBridgeTools(definitions);
    expect(eager.map((tool) => tool.defer)).toEqual(definitions.map(() => "never"));
    expect(eager.filter((tool) => tool.idempotent).map((tool) => tool.name))
      .toEqual(["docs_read", "browser_session_get_state", "helm_brief", "tag_list"]);
  });

  it("propagates isTerminal from defineBridgeTool and defineSessionBridgeTool to native SDK tools", () => {
    const definitions = [
      defineBridgeTool("terminal_tool", { isTerminal: true, handler: () => "ok" }),
      defineSessionBridgeTool("session_terminal_tool", { isTerminal: true, handler: () => "ok" }),
      defineBridgeTool("regular_tool", { handler: () => "ok" }),
    ];
    const [terminal, sessionTerminal, regular] = createNativeBridgeTools(definitions);
    expect(terminal.isTerminal).toBe(true);
    expect(sessionTerminal.isTerminal).toBe(true);
    expect("isTerminal" in regular).toBe(false);
  });

  it("prefers Bridge content contract text over SDK-shaped fields", () => {
    const result = convertBridgeToolResultToSdk({
      ...toolFailure("Restart pending"),
      content: [{
        type: "text",
        text: "Restart is pending.\nBridge tool contract: {\"terminal\":true,\"nextAction\":\"respond\"}.",
      }],
    });

    expect(result).toMatchObject({
      textResultForLlm: "Restart is pending.\nBridge tool contract: {\"terminal\":true,\"nextAction\":\"respond\"}.",
      resultType: "success",
    });
  });

  it("converts image results into SDK binary results", () => {
    const result = convertBridgeToolResultToSdk({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    });

    expect(result).toMatchObject({
      textResultForLlm: "",
      resultType: "success",
      binaryResultsForLlm: [
        {
          type: "image",
          data: "iVBORw0KGgo=",
          mimeType: "image/png",
        },
      ],
    });
  });

  it("relabels mismatched images on both Bridge and SDK-shaped results", () => {
    const jpegData = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64");

    // Bridge-shaped input: declared png but magic bytes say jpeg
    const bridgeResult = convertBridgeToolResultToSdk({
      type: "image",
      data: jpegData,
      mimeType: "image/png",
    });
    expect(bridgeResult, "bridge-shaped").toMatchObject({
      resultType: "success",
      binaryResultsForLlm: [{ type: "image", data: jpegData, mimeType: "image/jpeg" }],
    });

    // SDK-shaped input: declared png but magic bytes say jpeg
    const sdkResult = convertBridgeToolResultToSdk({
      textResultForLlm: "",
      resultType: "success",
      binaryResultsForLlm: [{ type: "image", data: jpegData, mimeType: "image/png" }],
    } as any);
    expect(sdkResult, "sdk-shaped").toMatchObject({
      resultType: "success",
      binaryResultsForLlm: [{ type: "image", data: jpegData, mimeType: "image/jpeg" }],
    });
  });

  it("leaves correctly-labeled SDK-shaped image binaries untouched", () => {
    const pngData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString("base64");

    const result = convertBridgeToolResultToSdk({
      textResultForLlm: "",
      resultType: "success",
      binaryResultsForLlm: [
        { type: "image", data: pngData, mimeType: "image/png" },
      ],
    } as any);

    expect(result).toMatchObject({
      binaryResultsForLlm: [
        { type: "image", data: pngData, mimeType: "image/png" },
      ],
    });
  });
});
