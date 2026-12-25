import { createElement, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session, Task } from "../api";
import { createDialogTestHarness, type DialogTestHarness } from "../test-dialog-harness";
import { findAllByTag, getReactProps, waitTick } from "../test-react-harness";

const api = vi.hoisted(() => ({ fetchTaskOverview: vi.fn() }));
vi.mock("../api", async (importOriginal) => ({ ...(await importOriginal<object>()), ...api }));

import TaskList from "./TaskList";

const NOW = "2026-08-07T16:00:00.000Z";
const LATER = "2026-08-07T17:00:00.000Z";

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1", title: "Current work", kind: "task", muted: false, deferred: false, status: "active",
    notes: "", priority: 0, order: 0, createdAt: NOW, updatedAt: NOW, activeSessionIds: [], sessionCount: 0, archivedSessionCount: 0, sessionLinksRevision: "rev-0", workItems: [], pullRequests: [],
    ...overrides,
  };
}

function createSession(sessionId: string, at = NOW): Session {
  return { sessionId, modifiedTime: at, lastVisibleActivityAt: at, archived: false, runState: "idle", diskSizeBytes: 0, triggerSummary: { count: 0, runningCount: 0, nextRunAt: null } };
}

describe("phone task list sections", () => {
  let harness: DialogTestHarness | null = null;
  afterEach(async () => { await harness?.cleanup(); harness = null; });

  async function renderList(overrides: Partial<ComponentProps<typeof TaskList>>) {
    api.fetchTaskOverview.mockResolvedValue({ generatedAt: NOW, sessionsComplete: true, counts: {}, tasks: [] });
    harness = await createDialogTestHarness();
    await harness.render(createElement(TaskList, { tasks: [], activeTaskId: null, onSelectTask: vi.fn(), onNewTask: vi.fn(), ...overrides }));
  }
  const text = () => harness!.dom.container.textContent ?? "";

  const row = (id: string) => findAllByTag(harness!.dom.container, "DIV").find((node) => getReactProps(node)?.["data-task-id"] === id);
  const rowIds = () => findAllByTag(harness!.dom.container, "DIV").map((node) => getReactProps(node)?.["data-task-id"]).filter(Boolean);
  const press = (id: string, key: string, altKey = false) => harness!.act(async () => {
    getReactProps(row(id))!.onKeyDown({ key, altKey, target: row(id), currentTarget: row(id), preventDefault: vi.fn() });
    await waitTick();
  });

  it("folds a branch onto its parent's status, moves tasks by keyboard, and finds archived ones by name", async () => {
    const onMoveTask = vi.fn();
    await renderList({
      onMoveTask,
      tasks: [
        createTask({ id: "trip", title: "Trip" }),
        createTask({ id: "city", title: "City", parentId: "trip" }),
        createTask({ id: "hotel", title: "Hotel", parentId: "city", activeSessionIds: ["ask"] }),
        createTask({ id: "tram", title: "Tram", parentId: "city", order: 1 }),
        createTask({ id: "map", title: "Old map", parentId: "city", order: 2, status: "archived" }),
      ],
      sessions: [{ ...createSession("ask"), needsUserInput: true }],
      isUnread: () => false,
    });
    expect(rowIds()).toEqual(["trip", "city", "hotel", "tram"]);
    await press("hotel", "ArrowDown", true);
    expect(onMoveTask).toHaveBeenCalledExactlyOnceWith("hotel", { parentId: "city", beforeId: "map" });

    await press("trip", "ArrowLeft");
    expect(rowIds()).toEqual(["trip"]);
    expect(getReactProps(row("trip"))).toMatchObject({ "aria-expanded": false, "data-task-status": "needs-input" });

    const filter = findAllByTag(harness!.dom.container, "INPUT")[0];
    await harness!.act(async () => { getReactProps(filter)!.onChange({ target: { value: "map" } }); await waitTick(); });
    expect(rowIds()).toEqual(["trip", "city", "map"]);
    await harness!.act(async () => { getReactProps(filter)!.onChange({ target: { value: "" } }); await waitTick(); });
    await press("trip", "ArrowRight");
    expect(rowIds()).toEqual(["trip", "city", "hotel", "tram"]);
  });

  it("shows due tasks with current work and names unread tasks inside the collapsed sections", async () => {
    await renderList({
      tasks: [
        createTask(),
        createTask({ id: "due", title: "Parked idea", deferred: true, nextTouchAt: "2000-01-01T00:00:00.000Z" }),
        createTask({ id: "deferred", title: "Next year", deferred: true, nextTouchAt: "9999-01-01T00:00:00.000Z", order: 1, activeSessionIds: ["parked-chat"] }),
        createTask({ id: "muted", title: "Quiet feed", muted: true, order: 2, activeSessionIds: ["feed-chat"] }),
        createTask({ id: "closed", title: "Closed work", status: "archived", order: 3, activeSessionIds: ["late-chat"] }),
        createTask({ id: "closed-read", title: "Old work", status: "archived", order: 4, activeSessionIds: ["old-chat"] }),
      ],
      sessions: [createSession("parked-chat", LATER), createSession("feed-chat", LATER), createSession("late-chat", LATER), createSession("old-chat")],
      isUnread: (_sessionId, time) => time === LATER,
    });
    expect(text()).toContain("Parked idea");
    const due = findAllByTag(harness!.dom.container, "DIV").find((node) => getReactProps(node)?.["data-task-id"] === "due");
    expect(getReactProps(due)?.title).toContain("Deferred · ready to revisit");
    expect(text()).not.toContain("Next year");
    expect(text()).not.toContain("Quiet feed");
    expect(text()).toContain("Set aside (2)1 unread");
    expect(text()).toContain("Archived (2)1 unread");

    for (const label of ["Set aside (2)", "Archived (2)"]) {
      const toggle = findAllByTag(harness!.dom.container, "BUTTON").find((node) => node.textContent?.includes(label));
      await harness!.act(async () => { getReactProps(toggle)!.onClick(); await waitTick(); });
    }
    const unreadRows = findAllByTag(harness!.dom.container, "DIV")
      .map((node) => getReactProps(node)?.["data-unread-task-id"]).filter(Boolean);
    expect(unreadRows).toEqual(["deferred", "closed"]);
  });
});
