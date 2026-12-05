import { afterEach, describe, expect, it, vi } from "vitest";
import { undoSessionTurn } from "./api";

const telemetryBatcherMock = vi.hoisted(() => ({
  enqueue: vi.fn(),
  flush: vi.fn(),
  flushSync: vi.fn(),
  getPendingCount: vi.fn(() => 0),
  dispose: vi.fn(),
}));

vi.mock("./telemetry-batcher", () => ({
  createTelemetryBatcher: () => telemetryBatcherMock,
}));

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    json: async () => body,
  } as Response;
}

describe("sendChatMessage", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("includes attachments in the request body when provided, omits the key otherwise", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/chat") {
        return jsonResponse({ status: "accepted" });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

    const { sendChatMessage } = await import("./api.js");

    await sendChatMessage("session-1", "(attachment)", [
      {
        type: "file",
        path: "attachments/screenshot.png",
        displayName: "screenshot.png",
      },
    ], undefined, { waitForDelivery: true, clientMessageId: "client-message-1" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/chat");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      sessionId: "session-1",
      prompt: "(attachment)",
      waitForDelivery: true,
      clientMessageId: "client-message-1",
      attachments: [
        {
          type: "file",
          path: "attachments/screenshot.png",
          displayName: "screenshot.png",
        },
      ],
    });

    fetchMock.mockClear();
    await sendChatMessage("session-1", "hello");

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      sessionId: "session-1",
      prompt: "hello",
    });
  });

  it("uploads blob attachments via /api/upload before /api/chat and reuses them on retry", async () => {
    const uploadedNames: string[] = [];
    let failSecondOnce = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/upload") {
        const form = init?.body as FormData;
        const file = form.get("file") as File;
        uploadedNames.push(file.name);
        if (file.name === "empty.txt" && failSecondOnce) {
          failSecondOnce = false;
          throw new TypeError("network reset");
        }
        return jsonResponse({
          displayName: file.name,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
        });
      }
      if (url === "/api/chat") {
        return jsonResponse({ status: "accepted" });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

    const { AttachmentUploadError, sendChatMessage } = await import("./api.js");
    const firstBlob = {
      type: "blob" as const,
      data: btoa("hello"),
      mimeType: "image/jpeg",
      displayName: "photo.jpg",
    };
    const emptyBlob = {
      type: "blob" as const,
      data: "",
      mimeType: "text/plain",
      displayName: "empty.txt",
    };
    const uploadedWithPreview = {
      type: "uploaded" as const,
      displayName: "already.png",
      mimeType: "image/png",
      size: 42,
      previewUrl: "blob:preview-1",
    };

    const uploadFailure = sendChatMessage("session-1", "check these", [firstBlob, emptyBlob, uploadedWithPreview]);
    await expect(uploadFailure).rejects.toBeInstanceOf(AttachmentUploadError);
    await expect(uploadFailure).rejects.toThrow("network reset");
    expect(uploadedNames).toEqual(["photo.jpg", "empty.txt"]);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/chat")).toBe(false);

    // Retrying with the same blob objects skips the already-uploaded photo.jpg.
    await sendChatMessage("session-1", "check these", [firstBlob, emptyBlob, uploadedWithPreview]);
    expect(uploadedNames).toEqual(["photo.jpg", "empty.txt", "empty.txt"]);

    const chatCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/chat");
    expect(JSON.parse(String(chatCall?.[1]?.body))).toEqual({
      sessionId: "session-1",
      prompt: "check these",
      attachments: [
        { type: "uploaded", displayName: "photo.jpg", mimeType: "image/jpeg", size: 5 },
        { type: "uploaded", displayName: "empty.txt", mimeType: "text/plain", size: 0 },
        { type: "uploaded", displayName: "already.png", mimeType: "image/png", size: 42 },
      ],
    });
  });

  it("throws ApiError and skips /api/chat when /api/upload rejects with an HTTP error", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/upload") {
        return {
          ok: false,
          status: 400,
          statusText: "Bad Request",
          json: async () => ({ error: "File too large" }),
        } as Response;
      }
      throw new Error(`Unexpected fetch URL: ${String(input)}`);
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

    const { ApiError, sendChatMessage } = await import("./api.js");

    await expect(
      sendChatMessage("session-1", "hi", [{ type: "blob", data: btoa("x"), mimeType: "image/png" }]),
    ).rejects.toMatchObject({ name: "ApiError", status: 400, message: "File too large" });
    await expect(
      sendChatMessage("session-1", "hi", [{ type: "blob", data: btoa("x"), mimeType: "image/png" }]),
    ).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/chat")).toBe(false);
  });
});

describe("chat history client API", () => {
  it("posts the raw user turn boundary to the undo endpoint", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ eventsRemoved: 3 }),
    })));

    await expect(undoSessionTurn("session/one", "user-event-2"))
      .resolves.toEqual({ eventsRemoved: 3 });

    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      "/api/sessions/session%2Fone/undo",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId: "user-event-2" }),
      },
    );

    vi.unstubAllGlobals();
  });
});
