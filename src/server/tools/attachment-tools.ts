import { homedir } from "node:os";
import { join } from "node:path";
import { publishOutboundAttachment } from "../outbound-attachments.js";
import { renderPublishedAttachment, resolvePublishableAttachmentSourcePath } from "../session-formatting.js";
import { toolFailure } from "../tool-results.js";
import type { AppContext } from "../app-context.js";
import { BRIDGE_TOOLS_REPO_ROOT, getAttachmentApiBasePath } from "./helpers.js";
import {
  defineBridgeTool,
  defineSessionBridgeTool,
  registerBridgeToolDefinitions,
} from "../agent-tools-mcp/adapter.js";
import type { BridgeToolDefinition, BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";

export interface RegisterAttachmentToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

type SendAttachmentArgs = { path?: string; content?: string; displayName?: string };

export function createAttachmentToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  return [
  defineSessionBridgeTool("send_attachment", {
    description:
      "Send a requested file. Any file can be downloaded; chat previews images, Markdown, text/code, CSV, HTML, PDF, audio and video. " +
      "Pass path or content, not both; HTML (.html/.htm) requires path. Resend its path after editing; older copies stay unchanged. " +
      "In your next reply put the returned markdown verbatim in its own paragraph. State the takeaway without pasting or re-listing contents unless asked.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Existing file; absolute preferred, relative to Bridge repo root." },
        content: { type: "string", description: "UTF-8 text." },
        displayName: { type: "string", description: "Shown filename; required with content." },
      },
    },
    handler: async (args: SendAttachmentArgs, invocation) => {

      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      const content = typeof args.content === "string" ? args.content : undefined;
      const attachmentApiBasePath = getAttachmentApiBasePath(ctx);
      const published = publishOutboundAttachment({
        copilotHome: ctx.copilotHome ?? join(homedir(), ".copilot"),
        sessionId: invocation.sessionId,
        ...(rawPath ? { sourcePath: resolvePublishableAttachmentSourcePath(rawPath, BRIDGE_TOOLS_REPO_ROOT) } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(typeof args.displayName === "string" ? { displayName: args.displayName } : {}),
      });
      if (!published.ok) return toolFailure(published.error);

      const attachment = published.value;
      const rendered = renderPublishedAttachment(attachmentApiBasePath, invocation.sessionId, attachment);
      const instructions =
        `Attachment "${attachment.displayName}" is ready. ` +
        `In your next response, include this markdown exactly, in a paragraph of its own (and state the takeaway briefly without pasting the file's contents unless asked):\n\n${rendered.recommendedMarkdown}`;
      return {
        success: true,
        content: instructions,
        message: `Attachment "${attachment.displayName}" published`,
        attachmentId: attachment.attachmentId,
        displayName: attachment.displayName,
        mimeType: attachment.mimeType,
        size: attachment.size,
        url: rendered.urlPath,
        markdown: rendered.recommendedMarkdown,
        linkMarkdown: rendered.linkMarkdown,
        ...(rendered.imageMarkdown ? { imageMarkdown: rendered.imageMarkdown } : {}),
      };
    },
  }),
  ];
}

export function registerAttachmentTools(
  server: BridgeToolsMcpServer,
  ctx: AppContext,
  options: RegisterAttachmentToolsOptions = {},
): void {
  const definitions = createAttachmentToolDefinitions(ctx)
    .filter((tool) => !options.hiddenTools?.has(tool.name));
  registerBridgeToolDefinitions(server, definitions);
}
