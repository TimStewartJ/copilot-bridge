import { createElement } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../api";
import {
  COMPONENT_IMPORT_WARMUP_TIMEOUT_MS,
  createReactDomHarness,
  findAllByTag,
  getReactProps,
} from "../test-react-harness";

const viewerMocks = vi.hoisted(() => ({ openImageViewer: vi.fn(async () => {}) }));
vi.mock("./image-viewer", () => viewerMocks);
const previewMocks = vi.hoisted(() => ({ showFile: vi.fn() }));
vi.mock("./file-preview", async (importOriginal) => ({
  ...await importOriginal<typeof import("./file-preview")>(),
  showFile: previewMocks.showFile,
}));

type ChatAttachmentsModule = typeof import("./ChatAttachments");
let mod: ChatAttachmentsModule;
const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

beforeAll(async () => {
  const harness = await createReactDomHarness();
  try {
    mod = await import("./ChatAttachments");
  } finally {
    await harness.cleanup();
  }
}, COMPONENT_IMPORT_WARMUP_TIMEOUT_MS);

beforeEach(() => {
  previewMocks.showFile.mockClear();
  viewerMocks.openImageViewer.mockClear();
});

describe("attachmentImageSrc", () => {
  it("uses the bytes when present and the session's copy when history dropped them", () => {
    expect(mod.attachmentImageSrc({ type: "blob", data: "AAAA", mimeType: "image/png", displayName: "a.png" }))
      .toBe("data:image/png;base64,AAAA");
    expect(mod.attachmentImageSrc({ type: "blob", data: "", mimeType: "image/png", displayName: "my shot.png" }, id))
      .toBe(`/api/sessions/${id}/files/my%20shot.png`);
    expect(mod.attachmentImageSrc({ type: "blob", data: "", mimeType: "image/png", displayName: "a.png" })).toBeNull();
    expect(mod.attachmentImageSrc({ type: "file", path: `C:\\Users\\me\\.copilot\\session-state\\${id}\\files\\b.jpg` }, id))
      .toBe(`/api/sessions/${id}/files/b.jpg`);
    expect(mod.attachmentImageSrc({ type: "file", path: "C:\\elsewhere\\b.jpg" }, id)).toBeNull();
    expect(mod.attachmentImageSrc({ type: "file", path: `/home/me/.copilot/session-state/${id}/files/outgoing/b.jpg` }, id)).toBeNull();
  });
});

describe("parseOutboundAttachmentLink", () => {

  it("recognises send_attachment links, including a staging prefix and encoded names", () => {
    expect(mod.parseOutboundAttachmentLink(`/api/sessions/${id}/attachments/report.csv`))
      .toEqual({ url: `/api/sessions/${id}/attachments/report.csv`, name: "report.csv" });
    expect(mod.parseOutboundAttachmentLink(`/staging/p1/api/sessions/${id}/attachments/my%20chart.png`)?.name)
      .toBe("my chart.png");
  });

  it("ignores other links", () => {
    expect(mod.parseOutboundAttachmentLink("https://example.com/report.csv")).toBeNull();
    expect(mod.parseOutboundAttachmentLink(`/api/sessions/${id}/files/report.csv`)).toBeNull();
    expect(mod.parseOutboundAttachmentLink(`/api/sessions/not-a-session/attachments/report.csv`)).toBeNull();
    expect(mod.parseOutboundAttachmentLink(undefined)).toBeNull();
  });
});

describe("MessageAttachments", () => {
  it("shows images as a gallery that opens full screen and files as cards", async () => {
    const harness = await createReactDomHarness();
    const attachments: Attachment[] = [
      { type: "blob", data: "aGVsbG8=", mimeType: "image/png", displayName: "shot.png" },
      { type: "blob", data: "aGVsbG8=", mimeType: "text/markdown", displayName: "notes.md" },
    ];
    try {
      await harness.render(createElement(mod.MessageAttachments, { attachments }));

      const images = findAllByTag(harness.dom.container, "IMG");
      expect(images).toHaveLength(1);
      expect(images[0].getAttribute("src")).toBe("data:image/png;base64,aGVsbG8=");
      expect(harness.dom.container.textContent).toContain("notes.md");
      expect(harness.dom.container.textContent).toContain("MD");
      expect(harness.dom.container.textContent).toMatch(/\b5 (?:B|bytes)\b/);

      const open = findAllByTag(harness.dom.container, "BUTTON").find((button) => (
        button.getAttribute?.("aria-label") === "Open image shot.png"
      ));
      expect(open).toBeDefined();
      await harness.act(async () => {
        getReactProps(open)?.onClick?.({});
      });
      await vi.waitFor(() => expect(viewerMocks.openImageViewer).toHaveBeenCalledTimes(1));
      const [opened, index] = viewerMocks.openImageViewer.mock.calls[0] as unknown as [Array<Record<string, unknown>>, number];
      expect(index).toBe(0);
      expect(opened).toHaveLength(1);
      expect(opened[0]).toMatchObject({ src: "data:image/png;base64,aGVsbG8=", name: "shot.png", cropped: false });
      expect(opened[0].element).toBe(findAllByTag(harness.dom.container, "IMG")[0]);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("ComposerAttachmentTray", () => {
  it("opens a sent file from the session's copy when the chat can show it, and downloads it otherwise", async () => {
    const harness = await createReactDomHarness();
    const filesDir = `C:\\h\\.copilot\\session-state\\${id}\\files`;
    try {
      await harness.render(createElement(mod.MessageAttachments, {
        sessionId: id,
        attachments: [
          { type: "file", path: `${filesDir}\\data.csv`, displayName: "data.csv" },
          { type: "file", path: `${filesDir}\\bundle.zip`, displayName: "bundle.zip" },
        ],
      }));
      const link = findAllByTag(harness.dom.container, "A").find((node) => node.getAttribute?.("download") === "bundle.zip");
      expect(link?.getAttribute("href")).toBe(`/api/sessions/${id}/files/bundle.zip`);

      const tabLinks = findAllByTag(harness.dom.container, "A").filter((node) => node.getAttribute?.("target") === "_blank");
      expect(tabLinks.map((node) => node.getAttribute("href"))).toEqual([`/file/${id}/files/data.csv`]);
      expect(tabLinks[0].getAttribute("aria-label")).toBe("Open data.csv in a new tab");

      const open = findAllByTag(harness.dom.container, "BUTTON").find((button) => (
        button.getAttribute?.("aria-label") === "Open data.csv"
      ));
      await harness.act(async () => {
        getReactProps(open)?.onClick?.({});
      });
      expect(previewMocks.showFile).toHaveBeenCalledWith({ url: `/api/sessions/${id}/files/data.csv`, name: "data.csv" });
    } finally {
      await harness.cleanup();
    }
  });
  it("renders nothing when empty and shows an uploading tile while a file uploads", async () => {
    const harness = await createReactDomHarness();
    try {
      await harness.render(createElement(mod.ComposerAttachmentTray, { attachments: [], uploadingCount: 0, onRemove: () => {} }));
      expect(harness.dom.container.textContent).toBe("");

      await harness.render(createElement(mod.ComposerAttachmentTray, { attachments: [], uploadingCount: 1, onRemove: () => {} }));
      const status = findAllByTag(harness.dom.container, "DIV").find((node) => node.getAttribute?.("role") === "status");
      expect(status?.getAttribute("aria-label")).toBe("Uploading attachment");
    } finally {
      await harness.cleanup();
    }
  });

  it("renders the Original image toggle with size savings and calls onToggle", async () => {
    const harness = await createReactDomHarness();
    const onToggle = vi.fn();
    const attachments: Attachment[] = [
      { type: "blob", data: "aGVsbG8=", mimeType: "image/jpeg", displayName: "photo.jpg" },
    ];
    try {
      await harness.render(createElement(mod.ComposerAttachmentTray, {
        attachments,
        uploadingCount: 0,
        onRemove: () => {},
        imageQuality: {
          useOriginal: false,
          currentBytes: 700_000,
          originalBytes: 6_500_000,
          onToggle,
        },
      }));
      expect(harness.dom.container.textContent).toContain("Original");
      expect(harness.dom.container.textContent).toContain("684 KB · was 6.2 MB");

      const toggle = findAllByTag(harness.dom.container, "INPUT").find((node) => node.getAttribute?.("role") === "switch");
      expect(toggle).toBeDefined();
      await harness.act(async () => {
        getReactProps(toggle)?.onChange?.({ target: { checked: true } });
      });
      expect(onToggle).toHaveBeenCalledWith(true);

      await harness.render(createElement(mod.ComposerAttachmentTray, {
        attachments,
        uploadingCount: 0,
        onRemove: () => {},
        imageQuality: {
          useOriginal: false,
          currentBytes: 700_000,
          originalBytes: 12_000_000,
          disabled: true,
          disabledReason: "Original > 10 MB",
          onToggle,
        },
      }));
      expect(harness.dom.container.textContent).toContain("Original > 10 MB");
    } finally {
      await harness.cleanup();
    }
  });
});
