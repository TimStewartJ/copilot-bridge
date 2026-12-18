import { createElement } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../api";
import {
  COMPONENT_IMPORT_WARMUP_TIMEOUT_MS,
  createReactDomHarness,
  findAllByTag,
  getReactProps,
  waitUntilAct,
} from "../test-react-harness";

const apiMocks = vi.hoisted(() => ({ fetchWorkReferencePreview: vi.fn() }));

vi.mock("../api", async () => {
  const actual = await vi.importActual<typeof import("../api")>("../api");
  return { ...actual, fetchWorkReferencePreview: apiMocks.fetchWorkReferencePreview };
});

const previewMocks = vi.hoisted(() => ({ showFile: vi.fn(), showImages: vi.fn() }));
vi.mock("./file-preview", async (importOriginal) => ({
  ...await importOriginal<typeof import("./file-preview")>(),
  showFile: previewMocks.showFile,
}));
vi.mock("./ChatAttachments", async (importOriginal) => ({
  ...await importOriginal<typeof import("./ChatAttachments")>(),
  showImages: previewMocks.showImages,
}));

let MessageBubble: typeof import("./MessageBubble").default;

beforeAll(async () => {
  const harness = await createReactDomHarness();
  try {
    ({ default: MessageBubble } = await import("./MessageBubble"));
  } finally {
    await harness.cleanup();
  }
}, COMPONENT_IMPORT_WARMUP_TIMEOUT_MS);

beforeEach(() => {
  previewMocks.showFile.mockClear();
  previewMocks.showImages.mockClear();
  apiMocks.fetchWorkReferencePreview.mockReset();
});

describe("MessageBubble pending user messages", () => {
  it("visually mutes a user message while it is being sent", async () => {
    const harness = await createReactDomHarness();
    const message = {
      role: "user",
      content: "Hello",
      delivery: { failed: false },
    } satisfies ChatMessage;

    try {
      await harness.render(createElement(MessageBubble, { message }));

      const bubble = findAllByTag(harness.dom.container, "DIV").find((candidate) => (
        candidate.getAttribute?.("data-delivery-state") === "sending"
      ));
      expect(bubble).toBeDefined();
      expect(bubble?.getAttribute("aria-busy")).toBe("true");
      expect(bubble?.getAttribute("class")).toContain("opacity-60");
      expect(bubble?.getAttribute("class")).toContain("grayscale");
    } finally {
      await harness.cleanup();
    }
  });

 it("says a queued message is waiting to send", async () => {
   const harness = await createReactDomHarness();
   const message = {
     role: "user",
     content: "Later",
     delivery: { failed: false, queued: true },
   } satisfies ChatMessage;

   try {
     await harness.render(createElement(MessageBubble, { message }));

     const bubble = findAllByTag(harness.dom.container, "DIV").find((candidate) => (
       candidate.getAttribute?.("data-delivery-state") === "queued"
     ));
     expect(bubble?.getAttribute("aria-busy")).toBe("true");
     expect(harness.dom.container.textContent).toContain("Waiting to send");
     expect(harness.dom.container.textContent).not.toContain("Failed to send");
   } finally {
     await harness.cleanup();
   }
 });
});

describe("MessageBubble failed user messages", () => {
  it("renders a clear failed state and invokes retry", async () => {
    const harness = await createReactDomHarness();
    const onRetry = vi.fn();
    const message = {
      role: "user",
      content: "Please retry",
      delivery: { failed: true, error: "network unavailable" },
    } satisfies ChatMessage;

    try {
      await harness.render(createElement(MessageBubble, { message, onRetry }));

      const bubble = findAllByTag(harness.dom.container, "DIV").find((candidate) => (
        candidate.getAttribute?.("data-delivery-state") === "failed"
      ));
      expect(bubble).toBeDefined();
      expect(bubble?.getAttribute("aria-busy")).toBeNull();
      expect(bubble?.getAttribute("aria-invalid")).toBe("true");
      expect(bubble?.getAttribute("title")).toContain("network unavailable");
      expect(harness.dom.container.textContent).toContain("Failed to send");

      const failedSurface = findAllByTag(harness.dom.container, "DIV").find((candidate) => (
        candidate.getAttribute?.("class")?.includes("border-error/40")
      ));
      expect(failedSurface).toBeDefined();

      const retryButton = findAllByTag(harness.dom.container, "BUTTON").find((candidate) => (
        candidate.getAttribute?.("aria-label") === "Retry sending message"
      ));
      expect(retryButton).toBeDefined();
      const stopPropagation = vi.fn();
      await harness.act(async () => {
        getReactProps(retryButton)?.onClick?.({ stopPropagation });
      });

      expect(stopPropagation).toHaveBeenCalledOnce();
      expect(onRetry).toHaveBeenCalledOnce();
    } finally {
      await harness.cleanup();
    }
  });

});

describe("MessageBubble text selection mode", () => {
  it("renders clear instructions and a Done control beside selectable text", async () => {
    const harness = await createReactDomHarness();
    const onFinishSelectingText = vi.fn();
    const message = {
      id: "assistant-1",
      role: "assistant",
      content: "Select part of this response.",
    } satisfies ChatMessage;

    try {
      await harness.render(createElement(MessageBubble, {
        message,
        selectingText: true,
        onFinishSelectingText,
      }));

      expect(harness.dom.container.textContent).toContain("Press and hold or drag to select");
      const doneButton = findAllByTag(harness.dom.container, "BUTTON").find((candidate) => (
        candidate.getAttribute?.("aria-label") === "Finish selecting message text"
      ));
      expect(doneButton).toBeDefined();
      const controls = findAllByTag(harness.dom.container, "DIV").find((candidate) => (
        candidate.getAttribute?.("data-message-selection-controls") === "true"
      ));
      expect(controls).toBeDefined();

      await harness.act(async () => {
        getReactProps(doneButton)?.onClick?.();
      });
      expect(onFinishSelectingText).toHaveBeenCalledOnce();
    } finally {
      await harness.cleanup();
    }
  });
});

describe("MessageBubble Azure DevOps references", () => {
  it("renders a standalone work-item markdown link as the shared rich preview card", async () => {
    const url = "https://exampleorg.visualstudio.com/One/_workitems/edit/30000015";
    apiMocks.fetchWorkReferencePreview.mockResolvedValue({
      kind: "workItem",
      workItem: {
        id: "30000015",
        provider: "ado",
        title: "Review SDL bug",
        state: "Active",
        type: "Bug",
        assignedTo: "Alex Example",
        areaPath: "One\\Bridge",
        url,
      },
    });
    const harness = await createReactDomHarness();
    const message = {
      role: "assistant",
      content: `[Review SDL bug](${url})`,
    } satisfies ChatMessage;

    try {
      await harness.render(createElement(MessageBubble, { message }));
      await waitUntilAct(
        harness.act,
        () => findAllByTag(harness.dom.container, "DIV").some((candidate) => (
          candidate.getAttribute?.("data-work-reference-preview") === "loaded"
        )),
        { label: "work-reference preview load" },
      );

      expect(apiMocks.fetchWorkReferencePreview).toHaveBeenCalledWith(url);
      const preview = findAllByTag(harness.dom.container, "DIV").find((candidate) => (
        candidate.getAttribute?.("data-work-reference-preview") === "loaded"
      ));
      expect(preview).toBeDefined();
      const card = findAllByTag(harness.dom.container, "A").find((candidate) => (
        candidate.getAttribute?.("data-work-reference-kind") === "workItem"
      ));
      expect(card?.getAttribute("href")).toBe(url);
      expect(card?.getAttribute("target")).toBe("_blank");
      expect(harness.dom.container.textContent).toContain("Active");
      expect(harness.dom.container.textContent).toContain("Alex Example");
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps an inline ADO link as a normal markdown link", async () => {
    const url = "https://exampleorg.visualstudio.com/One/_workitems/edit/30000015";
    const harness = await createReactDomHarness();
    const message = {
      role: "assistant",
      content: `See [work item 30000015](${url}) before continuing.`,
    } satisfies ChatMessage;

    try {
      await harness.render(createElement(MessageBubble, { message, messageKey: "entry-1" }));

      expect(findAllByTag(harness.dom.container, "BUTTON")).toHaveLength(0);
      expect(apiMocks.fetchWorkReferencePreview).not.toHaveBeenCalled();
      expect(findAllByTag(harness.dom.container, "P")).toHaveLength(1);
      const [link] = findAllByTag(harness.dom.container, "A");
      expect(link?.getAttribute("href")).toBe(url);
      expect(link?.getAttribute("data-work-reference-kind")).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });
});

describe("MessageBubble images", () => {
  it("renders a markdown image in a reply as a figure outside <p> with response-wide viewer navigation", async () => {
    const harness = await createReactDomHarness();
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const src1 = `/api/sessions/${sessionId}/attachments/chart.png`;
    const src2 = `/api/sessions/${sessionId}/visuals/11111111-1111-1111-1111-111111111111`;
    const src3 = `/api/sessions/${sessionId}/images/gen-1.png`;
    const message = {
      role: "assistant",
      content: `Here it is:\n\n![chart.png](${src1} "Caption one")\n\n![Desktop](${src2}) ![Phone](${src2})`,
    } satisfies ChatMessage;
    const attachedVisuals = [{
      artifactId: "generated-gen-1.png",
      kind: "image" as const,
      title: "Generated concept",
      displayName: "gen-1.png",
      mimeType: "image/png",
      size: 4096,
      width: 1024,
      height: 1024,
      url: src3,
      downloadUrl: `${src3}?download`,
    }];
    try {
      await harness.render(createElement(MessageBubble, { message, attachedVisuals }));
      const figures = findAllByTag(harness.dom.container, "FIGURE");
      expect(figures.length).toBeGreaterThanOrEqual(3);
      for (const p of findAllByTag(harness.dom.container, "P")) {
        expect(findAllByTag(p, "FIGURE")).toHaveLength(0);
      }

      const open = findAllByTag(harness.dom.container, "BUTTON").find((b) => b.getAttribute?.("aria-label") === "Open image chart.png");
      expect(open).toBeDefined();
      expect(findAllByTag(open, "IMG")[0]?.getAttribute("src")).toBe(src1);

      await harness.act(async () => {
        getReactProps(open)?.onClick?.();
      });
      expect(previewMocks.showImages).toHaveBeenCalledTimes(1);
      const [slides, startIndex] = previewMocks.showImages.mock.calls[0]!;
      expect(startIndex).toBe(0);
      expect(slides).toHaveLength(4);
      expect(slides[0]).toMatchObject({ src: src1, caption: "Caption one" });
      expect(slides[3]).toMatchObject({ src: src3, name: "Generated concept", downloadUrl: `${src3}?download` });
    } finally {
      await harness.cleanup();
    }
  });

  it("caps gallery tiles at 6 with an overflow badge that opens PhotoSwipe with all images", async () => {
    const harness = await createReactDomHarness();
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const urls = Array.from({ length: 8 }, (_, i) => `/api/sessions/${sessionId}/visuals/00000000-0000-0000-0000-00000000000${i + 1}`);
    const message = {
      role: "assistant",
      content: urls.map((url, i) => `![Shot ${i + 1}](${url})`).join(" "),
    } satisfies ChatMessage;
    try {
      await harness.render(createElement(MessageBubble, { message }));
      expect(findAllByTag(harness.dom.container, "IMG")).toHaveLength(6);
      const overflowBtn = findAllByTag(harness.dom.container, "BUTTON").find(
        (b) => b.getAttribute?.("aria-label") === "Open Shot 6 and 2 more images",
      );
      expect(overflowBtn).toBeDefined();
      expect(harness.dom.container.textContent).toContain("+2");

      await harness.act(async () => {
        getReactProps(overflowBtn)?.onClick?.();
      });
      const [slides, startIndex] = previewMocks.showImages.mock.calls[0]!;
      expect(startIndex).toBe(5);
      expect(slides).toHaveLength(8);
    } finally {
      await harness.cleanup();
    }
  });

  it("shows a sent image from history through the session's copy", async () => {
    const harness = await createReactDomHarness();
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const message = {
      role: "user",
      content: "(image)",
      attachments: [{ type: "blob", data: "", mimeType: "image/png", displayName: "shot.png" }],
    } satisfies ChatMessage;
    try {
      await harness.render(createElement(MessageBubble, { message, sessionId }));
      const img = findAllByTag(harness.dom.container, "IMG")[0];
      expect(findAllByTag(harness.dom.container, "DIV").some((node) => node.getAttribute?.("data-delivery-state") === "sent")).toBe(true);
      expect(img?.getAttribute("src")).toBe(`/api/sessions/${sessionId}/files/shot.png`);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("MessageBubble sent files", () => {
  const base = "/api/sessions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/attachments";

  it("turns a paragraph of nothing but sent files into their cards", async () => {
    const harness = await createReactDomHarness();
    const message = {
      role: "assistant",
      content: `Both builds:\n\n[one.zip](${base}/one.zip)\n[Download two.zip](${base}/two.zip) · [three.zip](${base}/three.zip)\n\nDone.`,
    } satisfies ChatMessage;
    try {
      await harness.render(createElement(MessageBubble, { message }));

      const links = findAllByTag(harness.dom.container, "A");
      expect(links.map((link) => link.getAttribute("aria-label"))).toEqual(["Download one.zip", "Download two.zip", "Download three.zip"]);
      expect(harness.dom.container.textContent).toContain("Done.");
    } finally {
      await harness.cleanup();
    }
  });

  it("opens a sent file named inside a sentence instead of leaving the chat", async () => {
    const harness = await createReactDomHarness();
    const message = {
      role: "assistant",
      content: `Full patch: [Download change.diff](${base}/change.diff) and [the bundle](${base}/all.zip).`,
    } satisfies ChatMessage;
    try {
      await harness.render(createElement(MessageBubble, { message }));

      const open = findAllByTag(harness.dom.container, "BUTTON").find((button) => button.getAttribute?.("title") === "Open change.diff");
      expect(open?.textContent).toBe("change.diff");
      const download = findAllByTag(harness.dom.container, "A")[0];
      expect(download.textContent).toBe("the bundle");
      expect(download.getAttribute("download")).toBe("all.zip");

      await harness.act(async () => {
        getReactProps(open)?.onClick?.({});
      });
      expect(previewMocks.showFile).toHaveBeenCalledWith({ url: `${base}/change.diff`, name: "change.diff" });
    } finally {
      await harness.cleanup();
    }
  });
});

describe("MessageBubble actions", () => {
  it.each(["user", "assistant"] as const)("offers copy and the menu on a %s message, naming the message", async (role) => {
    const harness = await createReactDomHarness();
    const message = { role, content: "Hello" } satisfies ChatMessage;
    const actions = { onCopy: vi.fn(), onOpenMenu: vi.fn() };
    const button = (label: string) => findAllByTag(harness.dom.container, "BUTTON")
      .find((candidate) => candidate.getAttribute?.("aria-label") === label);
    const click = { preventDefault() {}, stopPropagation() {}, currentTarget: { getBoundingClientRect: () => ({ left: 10, bottom: 20 }) } };

    try {
      await harness.render(createElement(MessageBubble, { message, actions, messageKey: "entry-1" }));
      await harness.act(async () => {
        getReactProps(button("Copy message"))!.onClick(click);
        getReactProps(button("Open message actions"))!.onClick(click);
      });

      expect(actions.onCopy).toHaveBeenCalledWith("entry-1", message);
      expect(actions.onOpenMenu).toHaveBeenCalledWith(10, 24, "entry-1", message);

      await harness.render(createElement(MessageBubble, { message, actions, messageKey: "entry-1", copied: true }));
      expect(button("Copied message")).toBeDefined();
    } finally {
      await harness.cleanup();
    }
  });

  it("renders superseded progress notes in secondary text without changing standalone replies", async () => {
    const harness = await createReactDomHarness();
    const message = { role: "assistant", content: "Checking the logs.", progressUpdate: true } satisfies ChatMessage;

    try {
      await harness.render(createElement(MessageBubble, { message }));
      const fullContrast = findAllByTag(harness.dom.container, "DIV")
        .find((candidate) => candidate.getAttribute?.("class")?.includes("ds-prose"));
      expect(fullContrast?.getAttribute("data-progress-note")).toBeNull();
      expect(fullContrast?.getAttribute("class")).toContain("text-text-primary");

      await harness.render(createElement(MessageBubble, { message, progressNote: true }));
      const quietNote = findAllByTag(harness.dom.container, "DIV")
        .find((candidate) => candidate.getAttribute?.("data-progress-note") === "true");
      expect(quietNote).toBeDefined();
      expect(quietNote?.getAttribute("class")).toContain("text-text-secondary");
      expect(quietNote?.getAttribute("class")).not.toContain("text-text-primary");
    } finally {
      await harness.cleanup();
    }
  });
});

