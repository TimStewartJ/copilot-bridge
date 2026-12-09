import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestBus, setupTestDb } from "./helpers.js";
import { createTaskStore, type TaskStore } from "../task-store.js";
import { createTaskStartersStore, type TaskStartersStore } from "../task-starters-store.js";
import { AUTO_REFRESH_QUIET_MS, TaskStartersService } from "../task-starters.js";
import { createGlobalBus } from "../global-bus.js";
import type { DatabaseSync } from "../db.js";

let db: DatabaseSync;
let taskStore: TaskStore;
let starters: TaskStartersStore;

beforeEach(() => {
  db = setupTestDb();
  taskStore = createTaskStore(db, createTestBus());
  starters = createTaskStartersStore(db);
});

type ToolResult = { resultType: string; textResultForLlm?: string };
type SubmitTool = { name: string; handler: (args: Record<string, unknown>) => Promise<ToolResult> };

/** `chats` is what the model hands to submit_suggestions; undefined means it never calls it. */
function service(chats: unknown, extra: Record<string, unknown> = {}, options = {}, transcripts: Record<string, Array<{ role: string; content: string; timestamp?: string }>> = {}) {
  const prompts: string[] = [];
  const systemPrompts: string[] = [];
  const toolResults: ToolResult[] = [];
  const workers: Array<{ task?: { id: string } }> = [];
  const ctx = {
    ...extra,
    taskStore,
    taskStartersStore: starters,
    settingsStore: { getSettings: () => extra.settings ?? {} },
    sessionTitles: { getTitle: () => undefined },
    sessionManager: {
      isSessionBusy: (id: string) => ((extra.busy as string[] | undefined) ?? []).includes(id),
      readMessagesFromDisk: async (sessionId: string) => ({ messages: (transcripts[sessionId] ?? []).map((entry) => ({ type: "message", ...entry })) }),
      createDisposableWorkerSession: async (config: { systemPrompt: string; tools: SubmitTool[]; task?: { id: string } }) => {
        systemPrompts.push(config.systemPrompt);
        workers.push({ task: config.task });
        const submit = config.tools.find((tool) => tool.name === "submit_suggestions")!;
        return {
          session: {
            sendAndWait: async ({ prompt }: { prompt: string }) => {
              prompts.push(prompt);
              if (chats !== undefined) toolResults.push(await submit.handler({ chats }));
              if (extra.failAfterSubmit) throw new Error("Timeout after 600000ms waiting for session.idle");
              return undefined;
            },
            abort: async () => undefined,
          },
          dispose: async () => undefined,
        };
      },
    },
  } as unknown as ConstructorParameters<typeof TaskStartersService>[0];
  return { svc: new TaskStartersService(ctx, options), prompts, systemPrompts, toolResults, workers };
}

describe("task starters store", () => {
  it("replaces only the open set, closes each suggestion once, and goes with its task", () => {
    const task = taskStore.createTask("Example trip");
    const [first] = starters.replace(task.id, [{ label: "Book it", prompt: "Book the flight." }, { label: "Pack", prompt: "Make a packing list." }], "helm");
    expect(starters.close(task.id, first!.id, "dismissed")).toBe(true);
    expect(starters.close(task.id, first!.id, "used")).toBe(false);

    starters.replace(task.id, [{ label: "Check in", prompt: "Check in online.", playbook: "none" }], "refresh");
    expect(starters.list(task.id).map((starter) => [starter.label, starter.source, starter.playbook])).toEqual([["Check in", "refresh", "none"]]);
    expect(starters.listDismissedLabels(task.id)).toEqual(["Book it"]);

    taskStore.deleteTaskCascade(task.id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_starters").get()).toEqual({ n: 0 });
  });
});

describe("task starters refresh", () => {

  it("writes the model's chats for that task, and reports a reply that doesn't fit", async () => {
    const task = taskStore.createTask("Example launch");
    taskStore.linkSession(task.id, "chat-1");
    const good = service([{ label: "Draft the notes", prompt: "Draft the release notes." }], { settings: { userName: "Alex Example" } });
    await good.svc.refresh(task.id);
    const packet = JSON.parse(good.prompts[0]!);
    expect(packet.task).toMatchObject({ id: task.id, title: "Example launch" });
    expect(packet.recentChats).toEqual([{ id: "chat-1", title: "" }]);
    expect(good.workers[0]?.task?.id).toBe(task.id);
    expect(good.systemPrompts[0]).toContain("The user's name is Alex Example.");
    expect(good.svc.get(task.id)).toMatchObject({ refreshing: false, starters: [{ label: "Draft the notes", source: "refresh" }] });

    const bad = service([{ label: "x".repeat(200), prompt: "p" }]);
    await bad.svc.refresh(task.id);
    expect(bad.toolResults[0]?.resultType).toBe("failure");
    const after = bad.svc.get(task.id);
    expect(after.error).toMatch(/without suggesting/);
    expect(after.starters.map((starter) => starter.label)).toEqual(["Draft the notes"]);
  });

  it("keeps suggestions handed in before the worker's turn fails", async () => {
    const task = taskStore.createTask("Example errand");
    const { svc } = service([{ label: "Order it", prompt: "Order the lamp I picked." }], { failAfterSubmit: true });
    await svc.refresh(task.id);
    expect(svc.get(task.id)).toMatchObject({ starters: [{ label: "Order it" }] });
    expect(svc.get(task.id).error).toBeUndefined();
  });

  it("shows the model the latest reply of the task's most recent chat that isn't a scheduled run or still working", async () => {
    const task = taskStore.createTask("Example move");
    for (const id of ["old-chat", "new-chat", "monitor", "running"]) taskStore.linkSession(task.id, id);
    const states: Record<string, { triggeredBy?: string; lastVisibleActivityAt?: string }> = {
      "old-chat": { lastVisibleActivityAt: "2026-01-01T10:00:00Z" },
      "new-chat": { lastVisibleActivityAt: "2026-01-02T10:00:00Z" },
      monitor: { triggeredBy: "schedule", lastVisibleActivityAt: "2026-01-03T10:00:00Z" },
      running: { lastVisibleActivityAt: "2026-01-04T10:00:00Z" },
    };
    const { svc, prompts } = service([], { busy: ["running"], bridgeSessionStateStore: { getState: (id: string) => states[id] } }, {}, {
      "old-chat": [{ role: "assistant", content: "Booked the movers." }],
      "new-chat": [{ role: "assistant", content: "Compared three quotes." }, { role: "user", content: "Which is cheapest?" }, { role: "assistant", content: "The second quote is cheapest. Want me to book it?", timestamp: "2026-01-02T10:00:00Z" }],
      monitor: [{ role: "assistant", content: "Nothing new." }],
      running: [{ role: "assistant", content: "Checking the second quote now." }],
    });
    await svc.refresh(task.id);
    const packet = JSON.parse(prompts[0]!);
    expect(packet).toMatchObject({ latestReply: "The second quote is cheapest. Want me to book it?", latestReplyAt: "2026-01-02T10:00:00Z" });
  });
});

describe("task starters auto-refresh", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("refreshes a task once its chat stays quiet after a reply, skipping scheduled chats and recent refreshes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const bus = createGlobalBus();
    const task = taskStore.createTask("Example garden plan");
    taskStore.linkSession(task.id, "chat-1");
    taskStore.linkSession(task.id, "monitor-1");
    const states: Record<string, { triggeredBy?: string }> = { "monitor-1": { triggeredBy: "schedule" } };
    const reply = [{ label: "Order seeds", prompt: "Order the seeds on the list." }];
    const fullReply = `Drafted the bed layout. ${"Row details. ".repeat(200)}Shall I order the seeds?`;
    const { svc, prompts } = service(reply, { globalBus: bus, bridgeSessionStateStore: { getState: (id: string) => states[id] } }, { autoRefresh: true }, {
      "chat-1": [{ role: "assistant", content: fullReply }],
    });

    bus.emit({ type: "session:idle", sessionId: "monitor-1", assistantPreview: "Nothing new." });
    await vi.advanceTimersByTimeAsync(AUTO_REFRESH_QUIET_MS);
    expect(prompts).toHaveLength(0);

    bus.emit({ type: "session:idle", sessionId: "chat-1", assistantPreview: "Drafted the bed layout." });
    await vi.advanceTimersByTimeAsync(AUTO_REFRESH_QUIET_MS - 1);
    expect(prompts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(svc.get(task.id).refreshing).toBe(false));
    const { latestReply } = JSON.parse(prompts[0]!) as { latestReply: string };
    expect(latestReply.startsWith("Drafted the bed layout. Row details.")).toBe(true);
    expect(latestReply.endsWith("Shall I order the seeds?")).toBe(true);
    expect(latestReply.length).toBeLessThan(fullReply.length);
    expect(svc.get(task.id).starters).toMatchObject([{ label: "Order seeds", source: "auto" }]);

    bus.emit({ type: "session:idle", sessionId: "chat-1", assistantPreview: "Done." });
    await vi.advanceTimersByTimeAsync(AUTO_REFRESH_QUIET_MS);
    expect(prompts).toHaveLength(1);
    svc.dispose();
  });
});
