import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "../../api";
import { ServerCard } from "./ServerCard";
import { ServerEditor } from "./ServerEditor";
import { getNextTagMcpServerIds, TagMcpServerOption } from "./TagsSection";
import { summarizeMcpServerExecution } from "./mcp-display";

describe("summarizeMcpServerConfig", () => {
  it("summarizes requested and effective execution policy", () => {
    expect(summarizeMcpServerExecution({
      command: "agency",
      args: ["mcp", "ado"],
      executionScope: "shared",
    })).toBe("session isolated (shared requested)");
    expect(summarizeMcpServerExecution({
      command: "node",
      args: ["server.js"],
      executionScope: "session",
    })).toBe("session isolated (explicit)");
    expect(summarizeMcpServerExecution({
      type: "http",
      url: "https://example.com/mcp",
    })).toBe("direct");
  });
});

describe("tag MCP selection UI", () => {
  it("deduplicates selected registry server IDs while preserving order", () => {
    expect(getNextTagMcpServerIds(["alpha"], "beta", true)).toEqual(["alpha", "beta"]);
    expect(getNextTagMcpServerIds(["alpha"], "alpha", true)).toEqual(["alpha"]);
    expect(getNextTagMcpServerIds(["alpha", "beta"], "alpha", false)).toEqual(["beta"]);
  });

  it("renders registered server identity, default or helm badge, and selected state", () => {
    const server: McpServer = {
      id: "server-linear",
      name: "linear",
      config: { type: "http", url: "https://linear.example/mcp" },
      enabledByDefault: true,
      enabledForHelm: false,
      createdAt: "2026-05-01T00:00:00.000Z",
      updatedAt: "2026-05-01T00:00:00.000Z",
    };

    const html = renderToStaticMarkup(createElement(TagMcpServerOption, {
      server,
      checked: true,
      disabled: true,
      onChange: vi.fn(),
    }));
    const text = html.replace(/<!-- -->/g, "");

    expect(text).toContain("linear");
    expect(text).toContain("default");
    expect(text).toContain("http: https://linear.example/mcp");
    expect(html).toMatch(/<input[^>]*checked/);
    expect(html).toMatch(/<input[^>]*disabled/);

    const helmHtml = renderToStaticMarkup(createElement(TagMcpServerOption, {
      server: { ...server, enabledByDefault: false, enabledForHelm: true },
      checked: false,
      disabled: false,
      onChange: vi.fn(),
    }));
    expect(helmHtml.replace(/<!-- -->/g, "")).toContain("helm");
  });
});

describe("ServerCard", () => {
  it("offers By tag, Helm, and All attachment scopes as a segmented control on the row", () => {
    const html = renderToStaticMarkup(createElement(ServerCard, {
      name: "github",
      config: { type: "http", url: "https://example.com/mcp" },
      attachScope: "helm",
      onChangeAttachScope: vi.fn(),
      onEdit: vi.fn(),
      onRemove: vi.fn(),
    }));

    expect(html).toContain('aria-label="Attach scope for github"');
    expect(html).toContain("By tag");
    expect(html).toContain("Helm");
    expect(html).toContain("All");
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>.*Helm/);
  });
});

describe("ServerEditor", () => {
  it("offers automatic, shared, and session-isolated execution policies for local servers", () => {
    const html = renderToStaticMarkup(createElement(ServerEditor, {
      name: "ado",
      config: {
        command: "agency",
        args: ["mcp", "ado"],
        executionScope: "auto",
      },
      existingNames: [],
      onSave: vi.fn(),
      onCancel: vi.fn(),
    }));

    expect(html).toContain("Execution policy");
    expect(html).toContain("Automatic (recommended)");
    expect(html).toContain("Shared broker (when available)");
    expect(html).toContain("Session isolated");
    expect(html).toContain("eligible for broker validation");
  });
});
