import { createElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  advanceTimersByTimeAct,
  createReactDomHarness,
  findAllByTag,
  getReactProps,
  waitUntilAct,
  type ReactDomHarness,
} from "../../test-react-harness";
import { installDialogDom } from "../../test-dialog-harness";
import type { SessionModelMoveJob, SessionModelUsage } from "../../../shared/session-model-move.js";
import type { AppSettings } from "../../api";

const apiMocks = vi.hoisted(() => ({
  fetchSessionModelMove: vi.fn(),
  fetchSessionModelUsage: vi.fn(),
  startSessionModelMove: vi.fn(),
  cancelSessionModelMove: vi.fn(),
}));
const queryMocks = vi.hoisted(() => ({ invalidateQueries: vi.fn() }));

vi.mock("../../api", () => apiMocks);
vi.mock("../../queryClient", () => ({ queryClient: { invalidateQueries: queryMocks.invalidateQueries } }));
vi.mock("../../hooks/queries/useModels", () => ({
  useModelsQuery: () => ({
    data: [
      {
        id: "model-new",
        name: "New Model",
        supportedReasoningEfforts: ["low", "high"],
        billing: { tokenPrices: { maxPromptTokens: 200_000, longContext: { maxPromptTokens: 1_000_000 } } },
      },
      { id: "model-old", name: "Old Model" },
      { id: "model-off", name: "Disabled Model", policy: { state: "disabled" } },
    ],
  }),
}));

const { ModelMoveTool } = await import("./ModelMoveTool");

const USAGE: SessionModelUsage = {
  scannedAt: "2026-10-05T12:00:00.000Z",
  sessionCount: 15,
  unknownCount: 0,
  models: [
    { model: "model-old", sessionCount: 12, busyCount: 1 },
    { model: "model-retired", sessionCount: 3, busyCount: 0 },
  ],
};

function job(overrides: Partial<SessionModelMoveJob> = {}): SessionModelMoveJob {
  return {
    id: "move-1",
    status: "running",
    fromModel: "model-old",
    fromModels: ["model-old"],
    toModel: "model-new",
    includeArchived: false,
    compact: false,
    startedAt: "2026-10-05T12:00:00.000Z",
    updatedAt: "2026-10-05T12:00:00.000Z",
    total: 12,
    processed: 0,
    counts: { moved: 0, busy: 0, "needs-compaction": 0, changed: 0, failed: 0 },
    cancelRequested: false,
    results: [],
    ...overrides,
  };
}

const OPEN_LABEL = "Move chats";

function text(harness: ReactDomHarness): string {
  return harness.dom.container.textContent ?? "";
}

function button(harness: ReactDomHarness, label: string) {
  return findAllByTag(harness.dom.container, "BUTTON").reverse().find((candidate) =>
    candidate.textContent?.includes(label) || getReactProps(candidate)?.["aria-label"] === label);
}

async function click(harness: ReactDomHarness, label: string) {
  const target = button(harness, label);
  expect(target, `button "${label}"`).toBeDefined();
  await harness.act(async () => {
    await getReactProps(target)?.onClick?.();
  });
}

async function choose(harness: ReactDomHarness, index: number, value: string) {
  const select = findAllByTag(harness.dom.container, "SELECT")[index];
  await harness.act(async () => {
    getReactProps(select)?.onChange?.({ target: { value } });
  });
}

async function setArchiveScope(harness: ReactDomHarness, checked: boolean) {
  const [toggle] = findAllByTag(harness.dom.container, "INPUT");
  await harness.act(async () => { getReactProps(toggle)?.onChange?.({ target: { checked } }); });
}

async function renderSection(presets?: AppSettings["modelPresets"]) {
  const harness = await createReactDomHarness({ installDom: installDialogDom });
  function Launcher() {
    const [open, onOpenChange] = useState(false);
    return createElement(ModelMoveTool, { presets, open, onOpenChange });
  }
  await harness.render(createElement(Launcher));
  return harness;
}

/** Opens the form and picks the old model, then Custom and the new model. */
async function openAndChoose(harness: ReactDomHarness) {
  await click(harness, OPEN_LABEL);
  await waitUntilAct(harness.act, () => Boolean(button(harness, "Old Model")));
  await click(harness, "Old Model");
  await click(harness, "Custom");
  await choose(harness, 0, "model-new");
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(apiMocks)) mock.mockReset();
  queryMocks.invalidateQueries.mockReset();
  apiMocks.fetchSessionModelMove.mockResolvedValue({ job: null });
  apiMocks.fetchSessionModelUsage.mockResolvedValue(USAGE);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ModelMoveTool", () => {

  it("moves the chats to a tier with the tier's model, effort and context", async () => {
    const harness = await renderSection({
      preset2: { model: "model-new" },
      preset3: { model: "model-new", reasoningEffort: "high", contextTier: "long_context" },
    });
    try {
      await click(harness, OPEN_LABEL);
      await waitUntilAct(harness.act, () => Boolean(button(harness, "Old Model")));
      await click(harness, "Old Model");
      expect(getReactProps(button(harness, "Fast"))?.disabled).toBe(true);

      await click(harness, "model-retired");
      await click(harness, "Deep");
      expect(text(harness)).toContain("New Model · High · Long context (1M)");
      apiMocks.startSessionModelMove.mockResolvedValue(job({ total: 15, fromModels: ["model-old", "model-retired"] }));
      await click(harness, "Move 15 chats");
      expect(text(harness)).toContain("Old Model and model-retired to New Model");
      expect(apiMocks.startSessionModelMove).toHaveBeenCalledExactlyOnceWith({
        fromModels: ["model-old", "model-retired"],
        toModel: "model-new",
        reasoningEffort: "high",
        contextTier: "long_context",
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("applies a tier's standard context explicitly, so no chat keeps a larger window by default", async () => {
    const harness = await renderSection({ preset2: { model: "model-new" } });
    try {
      await click(harness, OPEN_LABEL);
      await waitUntilAct(harness.act, () => Boolean(button(harness, "Old Model")));
      await click(harness, "Old Model");
      await click(harness, "Standard");
      expect(text(harness)).toContain("New Model · each chat's effort · Standard context (200K)");
      apiMocks.startSessionModelMove.mockResolvedValue(job());
      await click(harness, "Move 12 chats");
      expect(apiMocks.startSessionModelMove).toHaveBeenLastCalledWith({
        fromModels: ["model-old"],
        toModel: "model-new",
        contextTier: "default",
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("applies the effort and context chosen for the new model to every chat", async () => {
    const harness = await renderSection();
    try {
      await openAndChoose(harness);
      const selects = findAllByTag(harness.dom.container, "SELECT");
      expect(selects).toHaveLength(3);
      expect(findAllByTag(selects[1], "OPTION").map((option) => option.textContent))
        .toEqual(["Keep each chat's", "Low", "High"]);
      expect(findAllByTag(selects[2], "OPTION").map((option) => option.textContent))
        .toEqual(["Keep each chat's size", "Standard context (200K)", "Long context (1M)"]);

      await choose(harness, 1, "high");
      await choose(harness, 2, "long_context");
      apiMocks.startSessionModelMove.mockResolvedValue(job());
      await click(harness, "Move 12 chats");
      expect(apiMocks.startSessionModelMove).toHaveBeenCalledWith({
        fromModels: ["model-old"],
        toModel: "model-new",
        reasoningEffort: "high",
        contextTier: "long_context",
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("starts the move, follows it, and reports what was left behind", async () => {
    const harness = await renderSection();
    try {
      await openAndChoose(harness);
      expect(text(harness)).toContain("Busy (1) and oversized chats are skipped.");
      expect(findAllByTag(findAllByTag(harness.dom.container, "SELECT")[0], "OPTION").map((option) => option.textContent))
        .toEqual(["Choose a model", "New Model", "Old Model"]);

      apiMocks.startSessionModelMove.mockResolvedValue(job());
      await click(harness, "Move 12 chats");
      expect(apiMocks.startSessionModelMove).toHaveBeenCalledWith({ fromModels: ["model-old"], toModel: "model-new" });
      expect(text(harness)).toContain("Moving chats from Old Model to New Model");
      expect(text(harness)).toContain("0 of 12 chats");

      apiMocks.fetchSessionModelMove.mockResolvedValue({ job: job({ processed: 5, counts: { ...job().counts, moved: 5 } }) });
      await advanceTimersByTimeAct(harness.act, 1_500);
      expect(text(harness)).toContain("5 of 12 chats");
      expect(queryMocks.invalidateQueries).not.toHaveBeenCalled();

      apiMocks.fetchSessionModelMove.mockResolvedValue({
        job: job({
          status: "completed",
          processed: 12,
          completedAt: "2026-10-05T12:05:00.000Z",
          counts: { moved: 9, busy: 1, "needs-compaction": 1, changed: 0, failed: 1 },
          results: [
            { sessionId: "busy-session-id", previousModel: "model-old", title: "Standup notes", outcome: "busy" },
            { sessionId: "long-session-id", previousModel: "model-old", title: "Long investigation", outcome: "needs-compaction", detail: "310,000 tokens, and model-new takes 200,000" },
            { sessionId: "moved-session-id", previousModel: "model-old", title: "Moved chat", outcome: "moved" },
            { sessionId: "failed-session-id", previousModel: "model-old", title: "Build review", outcome: "failed", detail: "Connection lost" },
          ],
        }),
      });
      await advanceTimersByTimeAct(harness.act, 1_500);
      await waitUntilAct(harness.act, () => text(harness).includes("Moved 9 of 12 chats"));

      expect(text(harness)).toContain("Moved 9 of 12 chats from Old Model to New Model");
      expect(text(harness)).toContain("Left as they were: 1 busy, 1 too long for New Model, 1 failed.");
      expect(text(harness)).toContain("Connection lost");
      expect(text(harness)).toContain("Standup notes");
      expect(text(harness)).toContain("Too long (310,000 tokens, and model-new takes 200,000)");
      expect(text(harness)).not.toContain("Moved chat");
      expect(queryMocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["session-model"] });

      const pollsWhenFinished = apiMocks.fetchSessionModelMove.mock.calls.length;
      await advanceTimersByTimeAct(harness.act, 6_000);
      expect(apiMocks.fetchSessionModelMove).toHaveBeenCalledTimes(pollsWhenFinished);
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps the archive opt-in for retries but not for a new move", async () => {
    const finished = job({
      includeArchived: true,
      status: "completed",
      total: 16,
      processed: 16,
      counts: { moved: 13, busy: 2, "needs-compaction": 1, changed: 0, failed: 0 },
    });
    apiMocks.startSessionModelMove.mockResolvedValue(finished);
    const harness = await renderSection();
    try {
      await openAndChoose(harness);
      expect(text(harness)).toContain("Include archived chats and tasks");
      apiMocks.fetchSessionModelUsage.mockResolvedValueOnce({
        ...USAGE, sessionCount: 16, models: [{ model: "model-old", sessionCount: 16, busyCount: 1 }],
      });
      await setArchiveScope(harness, true);
      expect(apiMocks.fetchSessionModelUsage).toHaveBeenLastCalledWith({ refresh: false, includeArchived: true });
      await click(harness, "Move 16 chats");
      expect(apiMocks.startSessionModelMove).toHaveBeenLastCalledWith({
        fromModels: ["model-old"], toModel: "model-new", includeArchived: true,
      });
      await waitUntilAct(harness.act, () => text(harness).includes("Moved 13 of 16 chats"));
      expect(text(harness)).toContain("Includes archived chats and tasks");

      apiMocks.startSessionModelMove.mockResolvedValueOnce({ ...finished, id: "move-2" });
      await click(harness, "Compact and move 1 chat");
      expect(apiMocks.startSessionModelMove).toHaveBeenLastCalledWith({ retryJobId: "move-1", compact: true });
      await click(harness, "Retry 2 chats");
      expect(apiMocks.startSessionModelMove).toHaveBeenLastCalledWith({ retryJobId: "move-2", compact: false });

      await click(harness, "Move other chats");
      expect(getReactProps(findAllByTag(harness.dom.container, "INPUT")[0])?.checked).toBe(false);
      expect(getReactProps(button(harness, "Move chats"))?.disabled).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it("opens the model-move form on demand and closes it after all selected chats move", async () => {
    apiMocks.startSessionModelMove.mockResolvedValue(job({
      status: "completed",
      processed: 12,
      counts: { ...job().counts, moved: 12 },
    }));
    const harness = await renderSection();
    try {
      await waitUntilAct(harness.act, () => apiMocks.fetchSessionModelMove.mock.calls.length === 1);
      expect(text(harness)).toBe(OPEN_LABEL);
      expect(getReactProps(button(harness, OPEN_LABEL))?.["aria-haspopup"]).toBe("dialog");
      expect(apiMocks.fetchSessionModelUsage).not.toHaveBeenCalled();

      await click(harness, OPEN_LABEL);
      await waitUntilAct(harness.act, () => Boolean(button(harness, "Old Model")));

      expect(apiMocks.fetchSessionModelUsage).toHaveBeenCalledWith({ refresh: false, includeArchived: false });
      await click(harness, "Select all");
      await click(harness, "Custom");
      await choose(harness, 0, "model-old");
      expect(text(harness)).toContain("Chats already on Old Model are excluded.");
      expect(getReactProps(button(harness, "Move 3 chats"))?.disabled).toBe(false);
      await click(harness, "Clear");
      expect(getReactProps(button(harness, "Move chats"))?.disabled).toBe(true);

      await click(harness, "Old Model");
      await choose(harness, 0, "model-new");
      await click(harness, "Move 12 chats");
      await waitUntilAct(harness.act, () => Boolean(button(harness, "Done")));
      expect(text(harness)).toContain("Moved 12 of 12 chats from Old Model to New Model");
      expect(text(harness)).not.toContain("Left as they were");
      expect(button(harness, "Retry")).toBeUndefined();

      await click(harness, "Done");
      expect(text(harness)).toBe(OPEN_LABEL);
      expect(findAllByTag(harness.dom.container, "SELECT")).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("shows why a move could not start and keeps the form", async () => {
    apiMocks.startSessionModelMove.mockRejectedValue(new Error("Model is not available: model-new"));
    const harness = await renderSection();
    try {
      await openAndChoose(harness);
      await click(harness, "Move 12 chats");
      await waitUntilAct(harness.act, () => text(harness).includes("Model is not available: model-new"));
      expect(findAllByTag(harness.dom.container, "SELECT")).toHaveLength(3);
    } finally {
      await harness.cleanup();
    }
  });

  it("picks up a move that is already running and can stop it", async () => {
    apiMocks.fetchSessionModelMove.mockResolvedValue({ job: job({ processed: 3 }) });
    apiMocks.cancelSessionModelMove.mockResolvedValue({ job: job({ processed: 3, cancelRequested: true }) });
    const harness = await renderSection();
    try {
      await waitUntilAct(harness.act, () => text(harness).includes("3 of 12"));
      await click(harness, OPEN_LABEL);
      expect(text(harness)).toContain("3 of 12 chats");
      await click(harness, "Close dialog");
      expect(text(harness)).toBe(`${OPEN_LABEL} · 3 of 12`);
      expect(apiMocks.fetchSessionModelUsage).not.toHaveBeenCalled();
      await click(harness, OPEN_LABEL);

      await click(harness, "Stop");
      expect(apiMocks.cancelSessionModelMove).toHaveBeenCalledExactlyOnceWith("move-1");
      expect(getReactProps(button(harness, "Stopping…"))?.disabled).toBe(true);

      apiMocks.fetchSessionModelMove.mockResolvedValue({
        job: job({ status: "cancelled", processed: 4, cancelRequested: true, counts: { ...job().counts, moved: 4 } }),
      });
      await advanceTimersByTimeAct(harness.act, 1_500);
      await waitUntilAct(harness.act, () => text(harness).includes("Stopped early."));
      expect(text(harness)).toContain("Stopped early. Moved 4 of 12 chats from Old Model to New Model");
      expect(text(harness)).toContain("Left as they were: 8 not tried.");
      await click(harness, "Done");
      await click(harness, OPEN_LABEL);
      await click(harness, "Last results");
      expect(button(harness, "Retry 8 chats")).toBeDefined();
    } finally {
      await harness.cleanup();
    }
  });

  it("says so when the server forgot the move after a restart", async () => {
    apiMocks.fetchSessionModelMove.mockResolvedValueOnce({ job: job({ processed: 3 }) });
    const harness = await renderSection();
    try {
      await waitUntilAct(harness.act, () => text(harness).includes("3 of 12"));
      await click(harness, OPEN_LABEL);
      apiMocks.fetchSessionModelMove.mockResolvedValue({ job: null });
      await advanceTimersByTimeAct(harness.act, 1_500);
      await waitUntilAct(harness.act, () => text(harness).includes("The server restarted before the move finished."));
      expect(findAllByTag(harness.dom.container, "SELECT")).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("offers a retry when the chats cannot be counted", async () => {
    apiMocks.fetchSessionModelUsage.mockRejectedValueOnce(new Error("Session list is unavailable"));
    const harness = await renderSection();
    try {
      await click(harness, OPEN_LABEL);
      await waitUntilAct(harness.act, () => text(harness).includes("Session list is unavailable"));

      await click(harness, "Retry");
      await waitUntilAct(harness.act, () => Boolean(button(harness, "Old Model")));
      expect(text(harness)).not.toContain("Session list is unavailable");
    } finally {
      await harness.cleanup();
    }
  });

  it("cannot move using a late count from the other archive scope", async () => {
    const harness = await renderSection();
    try {
      await openAndChoose(harness);
      let finish!: (usage: SessionModelUsage) => void;
      apiMocks.fetchSessionModelUsage.mockReturnValueOnce(new Promise<SessionModelUsage>((resolve) => { finish = resolve; }));
      await setArchiveScope(harness, true);
      expect(getReactProps(button(harness, "Move chats"))?.disabled).toBe(true);
      await setArchiveScope(harness, false);
      await harness.act(async () => {
        finish({ ...USAGE, models: [{ model: "only-in-archive", sessionCount: 5, busyCount: 0 }] });
      });
      expect(button(harness, "Move 12 chats")).toBeDefined();
      expect(text(harness)).not.toContain("only-in-archive");
    } finally {
      await harness.cleanup();
    }
  });
});
