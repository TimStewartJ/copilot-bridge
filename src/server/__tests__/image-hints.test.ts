import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ImageHintTracker, imageCountHint, readImageCountFromEvents } from "../image-hints.js";
import { makeTestDir } from "./helpers.js";

const event = (type: string, data: Record<string, unknown> = {}) => ({ type, data });

/** A tool result with images, as the runtime reports it live. */
function imageBatch(id: string, count: number, extra: Record<string, unknown> = {}) {
  return {
    type: "tool.execution_complete", id, ...extra,
    data: { result: { binaryResultsForLlm: Array.from({ length: count }, () => ({ type: "image", data: "AAAA" })) } },
  };
}

/** The same result as events.jsonl keeps it: the size without the data. */
function persisted(id: string, count = 1, extra: Record<string, unknown> = {}) {
  return {
    type: "tool.execution_complete", id, ...extra,
    data: { result: { binaryResultsForLlm: Array.from({ length: count }, () => ({ type: "image", byteLength: 300 })) } },
  };
}

function writeEvents(lines: unknown[], eol = "\n", tail = ""): string {
  const eventsPath = join(makeTestDir("image-hints"), "events.jsonl");
  writeFileSync(eventsPath, lines.map((line) => JSON.stringify(line)).join(eol) + tail);
  return eventsPath;
}

describe("readImageCountFromEvents", () => {
  it("counts main-agent images from the log, subtracts compactions, and settles an unfinished one", async () => {
    const replay = await readImageCountFromEvents(writeEvents([
      persisted("e2", 4),
      { type: "session.binary_asset", id: "e3", data: { data: "skipped" } },
      { id: "e4", ...event("session.compaction_start") },
      persisted("e5"),
      { id: "e6", ...event("session.compaction_complete", { success: true }) },
      persisted("e7", 3, { agentId: "sub" }),
      { type: "user.message", id: "e8", data: { attachments: [
        { type: "blob", mimeType: "image/png", byteLength: 3 },
        { type: "blob", mimeType: "text/plain", byteLength: 3 },
        { type: "file" },
      ] } },
      { id: "e10", ...event("session.compaction_start") },
    ], "\r\n", "\r\n{broken"));
    expect(replay.state).toEqual({ count: 2, compactionsInFlight: 0 });
    expect(replay.eventIds.has("e7")).toBe(false);
    expect((await readImageCountFromEvents(join(makeTestDir("image-hints-missing"), "events.jsonl"))).state.count).toBe(0);
  });

  it("starts over when the main agent's context is cleared, not a sub-agent's", async () => {
    const replay = await readImageCountFromEvents(writeEvents([
      persisted("e2", 15),
      { id: "e3", ...event("session.compaction_start") },
      { id: "e4", ...event("session.context_cleared", { messagesCleared: 6 }) },
      persisted("e5"),
      { id: "e6", agentId: "sub", ...event("session.context_cleared", { messagesCleared: 2 }) },
    ]));
    expect(replay.state).toEqual({ count: 1, compactionsInFlight: 0 });
    expect([...replay.eventIds]).toEqual(["e2", "e3", "e4", "e5"]);
  });
});

describe("ImageHintTracker", () => {
  it("hints once per threshold across parallel results, and again after compaction", async () => {
    const eventsPath = writeEvents([]);
    const tracker = new ImageHintTracker(() => eventsPath);
    const session = {};
    await tracker.attach("s1", session);
    tracker.observe("s1", session, imageBatch("history", 35));
    tracker.observe("s1", session, imageBatch("sub", 50, { agentId: "sub" }));
    // Parallel hooks all run before the first of their events.
    expect([3, 2, 1].map((added) => tracker.imageHint("s1", added))).toEqual([undefined, imageCountHint(40), undefined]);
    for (const [id, added] of [["b", 2], ["a", 3], ["c", 1]] as const) tracker.observe("s1", session, imageBatch(id, added));
    expect(tracker.imageHint("s1", 23)).toBeUndefined();
    expect(tracker.imageHint("s1", 1)).toBe(imageCountHint(65));

    tracker.observe("s1", session, event("session.compaction_start"));
    tracker.observe("s1", session, event("session.compaction_complete", { success: true }));
    expect(tracker.imageHint("s1", 39)).toBeUndefined();
    expect(tracker.imageHint("s1", 1)).toBe(imageCountHint(40));
  });

  it("applies events that arrived during the replay once, ignores other handles, and recounts after an undo", async () => {
    const eventsPath = writeEvents([persisted("old", 30)]);
    const tracker = new ImageHintTracker(() => eventsPath);
    const session = {};
    const counted = tracker.attach("s1", session);
    tracker.observe("s1", session, imageBatch("old", 30));
    tracker.observe("s1", session, imageBatch("new", 5));
    await counted;
    tracker.observe("s1", {}, imageBatch("other-handle", 30));
    expect(tracker.imageHint("s1", 4)).toBeUndefined();
    expect(tracker.imageHint("s1", 1)).toBe(imageCountHint(40));

    writeFileSync(eventsPath, JSON.stringify(persisted("old", 10)));
    await tracker.reload("s1");
    expect(tracker.imageHint("s1", 29)).toBeUndefined();
    expect(tracker.imageHint("s1", 1)).toBe(imageCountHint(40));
  });
});
