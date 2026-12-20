import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TransformedEntry } from "../event-transform.js";
import { readSessionHistory } from "../session-history-read.js";

const SESSION = "00000000-0000-4000-8000-000000000002";

function message(id: string, role: string, content: string, extra: Partial<TransformedEntry> = {}): TransformedEntry {
  return { id, type: "message", role, content, ...extra };
}

const HISTORY: TransformedEntry[] = [
  message("u1", "user", "Run the nightly gates on master."),
  message("p1", "assistant", "Starting the gates.", { progressUpdate: true }),
  { id: "t1", type: "tool", toolCall: { toolCallId: "c1", name: "powershell", result: "ok" } },
  {
    id: "a1",
    type: "tool",
    toolCall: {
      toolCallId: "c2", name: "task", isSubAgent: true, args: { name: "review-3" },
      result: `${"x".repeat(5_000)} ## Attention: the save proof has no failing control. ${"y".repeat(5_000)}`,
    },
  },
  { id: "t2", type: "tool", toolCall: { toolCallId: "c3", name: "view", parentToolCallId: "c2", result: "inner" } },
  message("r1", "assistant", "The gates pass; review-3 flagged the save proof."),
  message("u2", "user", "Fix the save proof."),
  message("r2", "assistant", "Fixed and merged."),
];

const readTranscript = vi.fn(async (_sessionId: string, opts?: { limit?: number }) => {
  const messages = opts?.limit ? HISTORY.slice(-opts.limit) : HISTORY;
  return { messages, total: HISTORY.length };
});

describe("readSessionHistory", () => {
  it("returns messages and sub-agent results and pages back from nextBefore", async () => {
    const latest = await readSessionHistory(readTranscript, SESSION, { limit: 2 });
    expect(latest.items.map((item) => item.content)).toEqual(["Fix the save proof.", "Fixed and merged."]);
    expect(latest.nextBefore).toBe(6);

    const earlier = await readSessionHistory(readTranscript, SESSION, { limit: 5, before: latest.nextBefore });
    expect(earlier.items.map((item) => [item.offset, item.role])).toEqual([[0, "user"], [3, "agent"], [5, "assistant"]]);
    expect(earlier.items[1]).toMatchObject({ agent: "review-3", truncated: true });
    expect(earlier.nextBefore).toBeUndefined();
  });

  it("keeps items containing every query word and clips long ones around the match", async () => {
    const result = await readSessionHistory(readTranscript, SESSION, { query: "ATTENTION save proof" });
    expect(result.matches).toBe(1);
    expect(result.items[0]!.content).toContain("## Attention: the save proof has no failing control.");
    expect(result.items[0]!.content.length).toBeLessThan(4_100);
  });

  it("includes resolved attachment paths, image-only user turns, and attachment-name queries", async () => {
    const filesDir = join("fake-home", "session-state", SESSION, "files");
    const entries: TransformedEntry[] = [
      message("u-img", "user", "", {
        attachments: [
          { type: "blob", mimeType: "image/png", displayName: "mockup-v2.png" },
          { type: "blob", mimeType: "image/png", displayName: "../escape.png" },
          { type: "file", path: join(filesDir, "spec.pdf"), displayName: "spec.pdf" },
        ],
      }),
      message("a-img", "assistant", "Reviewed the mockup."),
    ];
    const read = vi.fn(async () => ({ messages: entries, total: entries.length }));

    const result = await readSessionHistory(read, SESSION, { filesDir, query: "mockup-v2" });
    expect(result.matches).toBe(1);
    expect(result.items).toEqual([
      expect.objectContaining({
        offset: 0,
        role: "user",
        content: "",
        attachments: [
          { displayName: "mockup-v2.png", mimeType: "image/png", path: join(filesDir, "mockup-v2.png") },
          { displayName: "../escape.png", mimeType: "image/png" },
          { displayName: "spec.pdf", path: join(filesDir, "spec.pdf") },
        ],
      }),
    ]);
  });
});
