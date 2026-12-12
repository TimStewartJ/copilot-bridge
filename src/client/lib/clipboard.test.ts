import { afterEach, expect, it, vi } from "vitest";
import { writeClipboardText } from "./clipboard";

afterEach(() => vi.unstubAllGlobals());

it("uses native plain text selection for iOS labels that writeText can turn into URLs", async () => {
  const text = "Subject: hello world\n    second line with literal %20";
  const writeText = vi.fn();
  const device = { userAgent: "iPhone", maxTouchPoints: 5, clipboard: { writeText } };
  vi.stubGlobal("navigator", device);
  let selected = "";
  const field = {
    value: "", style: {}, setAttribute() {}, focus() {},
    select() { selected = this.value; },
  };
  const copy = vi.fn(() => true);
  const body = { appendChild: vi.fn(), removeChild: vi.fn() };
  vi.stubGlobal("document", { body, createElement: () => field, execCommand: copy });

  await writeClipboardText(text);
  expect(writeText).not.toHaveBeenCalled();
  expect(selected).toBe(text);
  expect(copy).toHaveBeenCalledWith("copy");

  device.userAgent = "Macintosh";
  copy.mockReturnValueOnce(false);
  body.removeChild.mockClear();
  await expect(writeClipboardText(text)).rejects.toThrow();
  expect(body.removeChild).toHaveBeenCalledWith(field);
  expect(writeText).not.toHaveBeenCalled();

  for (const value of ["echo hello world", "https://example.com/a%20b", "Subject: hello\r\nworld"]) {
    await writeClipboardText(value);
    expect(writeText).toHaveBeenLastCalledWith(value);
  }
  device.maxTouchPoints = 0;
  await writeClipboardText(text);
  expect(writeText).toHaveBeenLastCalledWith(text);
});
