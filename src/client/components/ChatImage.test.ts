import { createElement, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearImageDimensionCacheForTests, getCachedImageSize, recordImageSize } from "../lib/image-dimensions";
import { createReactDomHarness, findAllByTag, getReactProps } from "../test-react-harness";
import ChatImage from "./ChatImage";

const src = "/images/chart.png";
type Props = Partial<ComponentProps<typeof ChatImage>>;

async function imageView() {
  const harness = await createReactDomHarness();
  const root = harness.dom.container;
  const image = (): HTMLImageElement => findAllByTag(root, "IMG")[0];
  return {
    root,
    image,
    frame: () => image().parentElement ?? image().parentNode,
    shimmer: () => findAllByTag(root, "SPAN").find((span) => span.getAttribute("class")?.includes("chat-image-shimmer")),
    render: (props: Props = {}) => {
      const element = createElement(ChatImage, { src, alt: "Chart", name: "chart.png", ...props });
      return harness.render(props.asSpan ? createElement("p", null, element) : element);
    },
    load: (width: number, height: number) => harness.act(async () => {
      const el = image();
      markComplete(el, width, height);
      getReactProps(el)!.onLoad({ currentTarget: el });
    }),
    fail: () => harness.act(async () => { getReactProps(image())!.onError(); }),
    click: (button: HTMLElement) => harness.act(async () => { getReactProps(button)!.onClick(); }),
  };
}

function markComplete(image: HTMLImageElement, naturalWidth: number, naturalHeight: number) {
  Object.assign(image, { complete: true, naturalWidth, naturalHeight });
}

afterEach(() => {
  clearImageDimensionCacheForTests();
  vi.restoreAllMocks();
});

describe("ChatImage", () => {
  it("reserves the known frame before load and reveals the image without resizing it", async () => {
    const view = await imageView();
    await view.render({ width: 960, height: 480 });
    expect(view.frame()).toHaveProperty("style.width", "768px");
    expect(view.frame()).toHaveProperty("style.aspectRatio", "960 / 480");
    expect(view.image().getAttribute("width")).toBe("960");
    expect(view.image().getAttribute("height")).toBe("480");
    expect(view.image().getAttribute("class")).toContain("opacity-0");
    expect(view.shimmer()?.getAttribute("aria-hidden")).toBe("true");

    await view.load(960, 480);
    expect(view.image().getAttribute("class")).toContain("opacity-100");
    expect(view.shimmer()).toBeUndefined();
    expect(view.frame()).toHaveProperty("style.width", "768px");
    expect(view.frame()).toHaveProperty("style.aspectRatio", "960 / 480");
    expect(getCachedImageSize(src)).toEqual({ width: 960, height: 480 });
  });

  it("reveals an already-complete image at its true size without waiting for a load event", async () => {
    const view = await imageView();
    recordImageSize(src, 720, 480);
    await view.render({
      imgRef: (image) => { if (image) markComplete(image, 300, 240); },
    });

    expect(view.image().getAttribute("class")).toContain("opacity-100");
    expect(view.shimmer()).toBeUndefined();
    expect(view.frame()).toHaveProperty("style.width", "300px");
    expect(view.frame()).toHaveProperty("style.aspectRatio", "300 / 240");
    expect(getCachedImageSize(src)).toEqual({ width: 300, height: 240 });
  });

  it("reserves a 4:3 placeholder and learns natural dimensions on load", async () => {
    const view = await imageView();
    await view.render();
    expect(view.frame()).toHaveProperty("style.width", "448px");
    expect(view.frame()).toHaveProperty("style.aspectRatio", "4 / 3");
    expect(view.image().getAttribute("width")).toBeNull();

    await view.load(400, 800);
    expect(view.frame()).toHaveProperty("style.width", "192px");
    expect(view.frame()).toHaveProperty("style.aspectRatio", "400 / 800");
    expect(view.image().getAttribute("height")).toBe("800");
  });

  it("keeps the learned dimensions when a preview becomes an uncached file URL", async () => {
    const view = await imageView();
    await view.render({ src: "blob:https://bridge.example.test/demo" });
    await view.load(100, 200);

    await view.render();
    expect(view.frame()).toHaveProperty("style.width", "100px");
    expect(view.frame()).toHaveProperty("style.aspectRatio", "100 / 200");
    expect(view.shimmer()).toBeDefined();
  });

  it.each([
    [src, `${src}?retry=1`, `${src}?retry=2`],
    [`${src}?size=small#preview`, `${src}?size=small&retry=1#preview`, `${src}?size=small&retry=2#preview`],
    ["blob:https://bridge.example.test/demo", "blob:https://bridge.example.test/demo", "blob:https://bridge.example.test/demo"],
    ["data:image/png;base64,AAAA", "data:image/png;base64,AAAA", "data:image/png;base64,AAAA"],
  ])("retries %s outside the zoom button", async (source, first, second) => {
    const view = await imageView();
    await view.render({ src: source, width: 24, height: 24, onOpen: vi.fn() });
    await view.fail();

    const [, frame] = findAllByTag(view.root, "DIV");
    expect(frame?.parentNode).toBe(view.root);
    expect(frame.getAttribute("class")).toContain("min-h-24 min-w-44");
    expect(frame.textContent).toContain("Image unavailable");
    const retryButtons = findAllByTag(frame, "BUTTON");
    expect(retryButtons).toHaveLength(1);
    expect(retryButtons[0].textContent).toBe("Retry");

    await view.click(retryButtons[0]);
    expect(view.image().getAttribute("src")).toBe(first);
    expect(view.shimmer()).toBeDefined();
    await view.fail();
    await view.click(findAllByTag(view.root, "BUTTON")[0]);
    expect(view.image().getAttribute("src")).toBe(second);
  });

  it("delegates a failed thumbnail to its caller without offering an inline retry", async () => {
    const view = await imageView();
    const onError = vi.fn();
    await view.render({ onError, onOpen: vi.fn() });
    await view.fail();

    expect(onError).toHaveBeenCalledOnce();
    expect(view.image()).toBeUndefined();
    expect(findAllByTag(view.root, "BUTTON")).toHaveLength(0);
  });

  it("uses phrasing content inside a paragraph, including when a zoomable image fails", async () => {
    const view = await imageView();
    const errors = vi.spyOn(console, "error");
    await view.render({ asSpan: true, onOpen: vi.fn() });
    expect(findAllByTag(view.root, "DIV")).toEqual([view.root]);
    await view.fail();

    const [paragraph] = findAllByTag(view.root, "P");
    expect(paragraph.children[0].tagName).toBe("SPAN");
    expect(findAllByTag(paragraph, "DIV")).toHaveLength(0);
    expect(findAllByTag(paragraph, "BUTTON")).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
  });
});
