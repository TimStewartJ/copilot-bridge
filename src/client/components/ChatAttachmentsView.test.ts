import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionAttachmentsResponse } from "../api";
import { createReactDomHarness, findAllByTag, getReactProps } from "../test-react-harness";

const showImagesMock = vi.hoisted(() => vi.fn());
const showFileMock = vi.hoisted(() => vi.fn());
const visualModalMock = vi.hoisted(() => vi.fn());

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    API_BASE: "/staging/preview-abc",
  };
});

vi.mock("./ChatAttachments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ChatAttachments")>();
  return {
    ...actual,
    showImages: (...args: unknown[]) => showImagesMock(...args),
  };
});

vi.mock("./file-preview", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./file-preview")>();
  return {
    ...actual,
    showFile: (...args: unknown[]) => showFileMock(...args),
  };
});

vi.mock("./VisualArtifactModal", () => ({
  default: (props: unknown) => {
    visualModalMock(props);
    return createElement("div", { "data-testid": "visual-modal" }, "modal");
  },
}));

import ChatAttachmentsView from "./ChatAttachmentsView";

const SAMPLE_DATA: SessionAttachmentsResponse = {
  sessionId: "11111111-2222-3333-4444-555555555555",
  counts: { total: 4, assistant: 3, user: 1 },
  items: [
    {
      id: "visual:aaaa",
      source: "visual",
      origin: "assistant",
      title: "Architecture diagram",
      name: "architecture.mmd",
      mimeType: "text/vnd.mermaid",
      size: 512,
      kind: "diagram",
      url: "/api/sessions/11111111-2222-3333-4444-555555555555/visuals/aaaa",
      downloadUrl: "/api/sessions/11111111-2222-3333-4444-555555555555/visuals/aaaa/download",
      createdAt: "2026-12-05T12:00:00.000Z",
      visualKind: "mermaid",
      artifactId: "aaaa",
    },
    {
      id: "outbound:guide.html",
      source: "outbound",
      origin: "assistant",
      title: "guide.html",
      name: "guide.html",
      mimeType: "text/html",
      size: 4096,
      kind: "html",
      url: "/api/sessions/11111111-2222-3333-4444-555555555555/attachments/guide.html",
      downloadUrl: "/api/sessions/11111111-2222-3333-4444-555555555555/attachments/guide.html?download",
      createdAt: "2026-12-05T11:30:00.000Z",
    },
    {
      id: "generated:shot.png",
      source: "generated",
      origin: "assistant",
      title: "shot.png",
      name: "shot.png",
      mimeType: "image/png",
      size: 12000,
      kind: "image",
      url: "/api/sessions/11111111-2222-3333-4444-555555555555/images/shot.png",
      downloadUrl: "/api/sessions/11111111-2222-3333-4444-555555555555/images/shot.png?download",
      createdAt: "2026-12-05T11:00:00.000Z",
    },
    {
      id: "upload:receipt.png",
      source: "upload",
      origin: "user",
      title: "receipt.png",
      name: "receipt.png",
      mimeType: "image/png",
      size: 8000,
      kind: "image",
      url: "/api/sessions/11111111-2222-3333-4444-555555555555/files/receipt.png",
      downloadUrl: "/api/sessions/11111111-2222-3333-4444-555555555555/files/receipt.png?download",
      createdAt: "2026-12-05T10:00:00.000Z",
    },
  ],
};

afterEach(() => {
  showImagesMock.mockReset();
  showFileMock.mockReset();
  visualModalMock.mockReset();
});

describe("ChatAttachmentsView", () => {
  it("renders media and file sections, prefixes staging URLs, filters by sender, and opens each viewer", async () => {
    const harness = await createReactDomHarness();
    const onClose = vi.fn();
    const onRefresh = vi.fn();
    try {
      await harness.render(createElement(ChatAttachmentsView, {
        data: SAMPLE_DATA,
        loading: false,
        fetching: false,
        onRefresh,
        onClose,
      }));

      const images = findAllByTag(harness.dom.container, "img");
      expect(images).toHaveLength(2);
      expect(images[0].getAttribute("src")).toBe(
        "/staging/preview-abc/api/sessions/11111111-2222-3333-4444-555555555555/images/shot.png",
      );

      // Clicking the second image opens the full image gallery at index 1 with prefixed URLs.
      const buttons = findAllByTag(harness.dom.container, "button");
      const openReceipt = buttons.find((b) => b.getAttribute("aria-label") === "Open image receipt.png");
      expect(openReceipt).toBeDefined();
      await harness.act(async () => {
        (getReactProps(openReceipt!)?.onClick as () => void)();
      });
      expect(showImagesMock).toHaveBeenCalledTimes(1);
      expect(showImagesMock.mock.calls[0][1]).toBe(1);
      expect(showImagesMock.mock.calls[0][0][1].src).toBe(
        "/staging/preview-abc/api/sessions/11111111-2222-3333-4444-555555555555/files/receipt.png",
      );

      // Clicking a previewable file opens FileViewer with the staging-prefixed URL.
      const openGuide = buttons.find((b) => b.getAttribute("aria-label") === "Open guide.html");
      expect(openGuide).toBeDefined();
      await harness.act(async () => {
        (getReactProps(openGuide!)?.onClick as () => void)();
      });
      expect(showFileMock).toHaveBeenCalledWith({
        url: "/staging/preview-abc/api/sessions/11111111-2222-3333-4444-555555555555/attachments/guide.html",
        name: "guide.html",
        title: "guide.html",
      });

      // Clicking a Mermaid visual opens VisualArtifactModal.
      const openDiagram = buttons.find((b) => b.getAttribute("aria-label") === "Open Architecture diagram");
      expect(openDiagram).toBeDefined();
      await harness.act(async () => {
        (getReactProps(openDiagram!)?.onClick as () => void)();
      });
      expect(visualModalMock).toHaveBeenCalledTimes(1);

      // Filtering to "You (1)" shows only user uploads and hides assistant files.
      const youFilter = findAllByTag(harness.dom.container, "button").find((b) => b.textContent?.includes("You (1)"));
      expect(youFilter).toBeDefined();
      await harness.act(async () => {
        (getReactProps(youFilter!)?.onClick as () => void)();
      });
      expect(findAllByTag(harness.dom.container, "img")).toHaveLength(1);
      expect(harness.dom.container.textContent).not.toContain("guide.html");
    } finally {
      await harness.cleanup();
    }
  });

  it("shows empty state and error retry cleanly", async () => {
    const harness = await createReactDomHarness();
    const onRefresh = vi.fn();
    try {
      await harness.render(createElement(ChatAttachmentsView, {
        data: { sessionId: SAMPLE_DATA.sessionId, items: [], counts: { total: 0, assistant: 0, user: 0 } },
        loading: false,
        fetching: false,
        onRefresh,
        onClose: vi.fn(),
      }));
      expect(harness.dom.container.textContent).toContain("No attachments in this chat yet.");

      await harness.render(createElement(ChatAttachmentsView, {
        data: undefined,
        loading: false,
        fetching: false,
        error: "Network error",
        onRefresh,
        onClose: vi.fn(),
      }));
      expect(harness.dom.container.textContent).toContain("Network error");
      const retry = findAllByTag(harness.dom.container, "button").find((b) => b.textContent?.trim() === "Retry");
      expect(retry).toBeDefined();
      await harness.act(async () => {
        (getReactProps(retry!)?.onClick as () => void)();
      });
      expect(onRefresh).toHaveBeenCalledTimes(1);
    } finally {
      await harness.cleanup();
    }
  });
});
