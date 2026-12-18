import { toolFailure } from "../tool-results.js";
import type { AppContext } from "../app-context.js";
import { sessionVisualOwner } from "../visual-artifacts.js";
import { emitVisualPublished, publishVisualFromToolArgs, visualPublishedToolResult, VISUAL_CONTENT_TYPE_SCHEMA, VISUAL_KIND_SCHEMA } from "./visual-tool-publisher.js";
import {
  defineBridgeTool,
  defineSessionBridgeTool,
  registerBridgeToolDefinitions,
} from "../agent-tools-mcp/adapter.js";
import type { BridgeToolDefinition, BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";

export interface RegisterVisualToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

type PublishVisualArgs = {
  kind: "image" | "mermaid" | "vega-lite";
  title: string;
  path?: string;
  content?: string | Record<string, unknown>;
  mimeType?: string;
  displayName?: string;
  caption?: string;
  altText?: string;
};

export function createVisualToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  return [
  defineSessionBridgeTool("publish_visual", {
    description:
      "Publish an inline image or visual card. image: PNG/JPEG/GIF/WebP/BMP, no SVG; pass an absolute path or base64 content, not both " +
      "(mimeType is required with content; inferred from path extension if omitted). Returns a markdown embed to place inline in your final response " +
      "(put multiple images in one paragraph for a side-by-side gallery); unembedded images attach to your reply automatically. " +
      "mermaid: plain text diagram source in content, not base64. vega-lite: spec in content as a JSON string or object; inline data.values only, never data.url. " +
      "For HTML save a file and pass its path to send_attachment. Don't add Markdown for mermaid or vega-lite cards. State the takeaway without repeating contents unless asked.",
    parameters: {
      type: "object",
      properties: {
        kind: { ...VISUAL_KIND_SCHEMA },
        title: { type: "string", description: "Short title above the card." },
        path: { type: "string" },
        content: { ...VISUAL_CONTENT_TYPE_SCHEMA },
        mimeType: { type: "string" },
        displayName: { type: "string", description: "Download filename." },
        caption: { type: "string", description: "Shown below the card." },
        altText: { type: "string", description: "Image accessibility text." },
      },
      required: ["kind", "title"],
    },
    handler: async (args: PublishVisualArgs, invocation) => {
      const published = await publishVisualFromToolArgs(ctx, args, sessionVisualOwner(invocation.sessionId));
      if (!published.ok) return toolFailure(published.error);

      const artifact = published.value;
      emitVisualPublished(ctx, invocation.sessionId, artifact);
      return visualPublishedToolResult(artifact);
    },
  }),
  ];
}

export function registerVisualTools(
  server: BridgeToolsMcpServer,
  ctx: AppContext,
  options: RegisterVisualToolsOptions = {},
): void {
  const definitions = createVisualToolDefinitions(ctx)
    .filter((tool) => !options.hiddenTools?.has(tool.name));
  registerBridgeToolDefinitions(server, definitions);
}
