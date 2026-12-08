export const TASK_PANEL_DISCLOSURE_STORAGE_KEY = "bridge-task-panel-disclosures";

const TASK_PANEL_DISCLOSURE_IDS = ["work-items", "pull-requests", "docs", "triggers", "chats"] as const;

export type TaskPanelDisclosureId = (typeof TASK_PANEL_DISCLOSURE_IDS)[number];

type DisclosureStore = Record<string, Partial<Record<TaskPanelDisclosureId, boolean>>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readDisclosureStore(): DisclosureStore {
  try {
    const raw = localStorage.getItem(TASK_PANEL_DISCLOSURE_STORAGE_KEY);
    if (!raw) return {};

    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};

    const store: DisclosureStore = {};
    for (const [taskId, value] of Object.entries(parsed)) {
      if (!isRecord(value)) continue;

      const taskState: Partial<Record<TaskPanelDisclosureId, boolean>> = {};
      for (const disclosureId of TASK_PANEL_DISCLOSURE_IDS) {
        if (typeof value[disclosureId] === "boolean") {
          taskState[disclosureId] = value[disclosureId];
        }
      }
      if (Object.keys(taskState).length > 0) store[taskId] = taskState;
    }
    return store;
  } catch {
    return {};
  }
}

export function getTaskPanelDisclosureExpanded(
  taskId: string,
  disclosureId: TaskPanelDisclosureId,
): boolean {
  return readDisclosureStore()[taskId]?.[disclosureId] === true;
}

export function setTaskPanelDisclosureExpanded(
  taskId: string,
  disclosureId: TaskPanelDisclosureId,
  expanded: boolean,
): void {
  try {
    const store = readDisclosureStore();
    const taskState = { ...store[taskId] };

    if (expanded) {
      taskState[disclosureId] = true;
    } else {
      delete taskState[disclosureId];
    }

    if (Object.keys(taskState).length > 0) {
      store[taskId] = taskState;
    } else {
      delete store[taskId];
    }

    localStorage.setItem(TASK_PANEL_DISCLOSURE_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Expansion persistence is best-effort when storage is unavailable.
  }
}

export const TASK_PANEL_AGENT_SETUP_STORAGE_KEY = "bridge-task-panel-agent-setup-open";

/** Agent setup starts closed; once opened, it stays open everywhere. */
export function getTaskPanelAgentSetupExpanded(): boolean {
  try {
    return localStorage.getItem(TASK_PANEL_AGENT_SETUP_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function setTaskPanelAgentSetupExpanded(expanded: boolean): void {
  try {
    if (expanded) localStorage.setItem(TASK_PANEL_AGENT_SETUP_STORAGE_KEY, "true");
    else localStorage.removeItem(TASK_PANEL_AGENT_SETUP_STORAGE_KEY);
  } catch {
    // Best-effort, like the per-row disclosures above.
  }
}
