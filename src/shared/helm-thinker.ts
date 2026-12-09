// Helm's looks: runs over every Bridge that keep Helm's memory and write Home's brief.

export type HelmMemoryKind = "priority" | "rule" | "thread" | "person" | "date" | "picture";
export type HelmMemoryAuthor = "user" | "helm";
export type HelmMemoryStatus = "active" | "proposed" | "forgotten";
/** Whose move a task is, in Helm's view: the user, an agent, someone else, or no one yet. */
export type HelmThreadOwner = "user" | "agent" | "others" | "nobody";
export const HELM_THREAD_OWNERS: readonly HelmThreadOwner[] = ["user", "agent", "others", "nobody"];

export interface HelmMemoryEntry {
  id: string;
  kind: HelmMemoryKind;
  /** Identity for upserts: "<bridge>:<taskId>" for threads, a short name for people and dates. */
  key: string | null;
  text: string;
  source: string | null;
  author: HelmMemoryAuthor;
  status: HelmMemoryStatus;
  createdAt: string;
  updatedAt: string;
  /** When Helm last saw it was still true. */
  confirmedAt: string;
  uses: number;
  /** Ids of outside sources (MCP servers) that may have shaped this entry, read or carried in. */
  fromSources: string[];
  /** Threads: whose move Helm says the task is. */
  owner?: HelmThreadOwner | null;
  /** Threads: Helm holds off raising the task until this local date (YYYY-MM-DD). */
  holdUntil?: string | null;
  /** Threads: fingerprint of the next step, waiting-for and revisit date behind the line. */
  basis?: string | null;
}

/** Most active entries of each kind; publication beyond these is refused so memory stays small. */
export const HELM_MEMORY_LIMITS: Record<HelmMemoryKind, number> = {
  priority: 15,
  rule: 40,
  thread: 120,
  person: 50,
  date: 50,
  picture: 1,
};
export const HELM_PICTURE_MAX_WORDS = 4000;
export const HELM_ENTRY_MAX_CHARS = 600;
/** A fact not confirmed for this long is sent back to the thinker to re-check or drop. */
export const HELM_STALE_AFTER_DAYS = 30;

export type HelmRunTrigger = "schedule" | "manual" | "event";
export type HelmRunStatus = "running" | "done" | "failed";
export type HelmPublishedKind = "brief" | "merged" | "quiet";

export interface HelmRunView {
  id: string;
  sessionId: string;
  trigger: HelmRunTrigger;
  rebuild: boolean;
  status: HelmRunStatus;
  publishedKind?: HelmPublishedKind | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  model: string | null;
  effort: string | null;
  credits: number | null;
  /** How many changed tasks and conversations the run was given to look at. */
  changeCount: number | null;
  bridges: HelmBridgeStatus[];
  /** The outside sources the run could read, and whether it did. */
  sources: HelmRunSourceStatus[];
  /** Ids of outside sources that may have shaped this run's brief, read now or carried in. */
  fromSources: string[];
  /** False once retention deleted the run's conversation. */
  transcriptAvailable: boolean;
  /** When the user first had this run's brief on screen; null while it is new to them. */
  seenAt: string | null;
}

export interface HelmRunSourceStatus {
  serverId: string;
  name: string;
  ok: boolean;
  error?: string;
  /** The run read something from it. */
  used: boolean;
}

export interface HelmBridgeStatus {
  id: string;
  label: string;
  ok: boolean;
  error?: string;
}

/** Where an item or link points: this Bridge or a peer. */
export interface HelmTarget {
  bridge: string;
  sessionId?: string;
  taskId?: string;
}

export type HelmActionDo =
  | { type: "answer"; bridge: string; sessionId: string; requestId: string; answer: string; wasFreeform: boolean }
  | { type: "send"; bridge: string; sessionId: string; message: string }
  | { type: "tick"; bridge: string; actionId: string }
  | { type: "close_tasks"; bridge: string; taskIds: string[] }
  /** Starts a chat on a local task that proposes tidying its instructions and notes. */
  | { type: "tidy_task"; bridge: string; taskId: string }
  /** Starts a new local chat (optionally linked to a task) with a prepared prompt. */
  | { type: "start_chat"; bridge: string; taskId?: string; prompt: string }
  | { type: "open"; bridge: string; sessionId?: string; taskId?: string };

export interface HelmAction {
  id: string;
  label: string;
  primary?: boolean;
  do: HelmActionDo;
  /** Where an open action goes, resolved by the server. */
  url?: string;
}

export type HelmItemKind = "question" | "decision" | "due" | "connects" | "fyi";

export interface HelmEvidence {
  label: string;
  /** Bridge target (session or task); omitted for external web citations. */
  target?: HelmTarget;
  url?: string;
}

export interface HelmBriefItem {
  id: string;
  kind: HelmItemKind;
  bridge: string;
  title: string;
  recommendation: string;
  why?: string;
  evidence: HelmEvidence[];
  actions: HelmAction[];
  /** Where "Answer…" sends free text: a question waiting for a typed answer, or a conversation. */
  reply?: { bridge: string; sessionId: string; requestId?: string };
  /** Link to open, resolved by the server. */
  url?: string;
  /** The outside source the item rests on (its name in the run), when it came from one. */
  source?: string;
}

export interface HelmProposal {
  id: string;
  text: string;
  actions: HelmAction[];
}

export interface HelmWatching {
  text: string;
  bridge: string;
  taskId?: string;
  url?: string;
}

/** Needs the user now by its live fields (idle, waits on no one, date due), whatever Helm says. */
export interface HelmOnYou {
  bridge: string;
  taskId: string;
  title: string;
  nextAction?: string;
  reasons: string[];
  url?: string;
}

/** How Helm names an outside source whose server was deleted. */
export const HELM_REMOVED_SOURCE = "a removed source";

/** Most tasks the brief lists under "On you"; the rest are counted. */
export const HELM_MAX_ON_YOU = 8;

export interface HelmBrief {
  summary: string;
  items: HelmBriefItem[];
  proposals: HelmProposal[];
  watching: HelmWatching[];
  /** Briefs written before this list existed have none. */
  onYou?: HelmOnYou[];
  /** Tasks that need the user beyond those listed. */
  onYouMore?: number;
}

/** "pending" while a clicked action is being carried out, so it can only run once. */
export type HelmItemStatus = "open" | "pending" | "done" | "dismissed";

export interface HelmItemState {
  itemId: string;
  status: HelmItemStatus;
  outcome: string | null;
  updatedAt: string;
}

export interface HelmHandledView {
  id: string;
  kind: "mark_read";
  bridge: string;
  sessionId: string;
  title: string;
  why: string;
  at: string;
  undoneAt: string | null;
  url?: string;
}

export interface HelmMemoryChange {
  op: "added" | "updated" | "removed" | "proposed" | "confirmed";
  kind: HelmMemoryKind;
  text: string;
}

export interface HelmBriefStatus {
  /** Latest completed brief, independent of a run still in progress. */
  runId: string | null;
  seen: boolean;
  running: boolean;
}

export interface HelmBriefResponse {
  run: HelmRunView | null;
  brief: HelmBrief | null;
  itemStates: Record<string, HelmItemState>;
  handled: HelmHandledView[];
  changes: HelmMemoryChange[];
  /** Rules and priorities Helm proposed that the user has not kept or forgotten yet. */
  proposed: HelmMemoryEntry[];
  running: HelmRunView | null;
  lastFailure: HelmRunView | null;
  nextRunAt: string | null;
  /** Things this Bridge noticed after the brief was written. */
  since: { questions: number; replies: number };
  settings: HelmThinkerSettings;
  /** True in a staged preview: no scheduled runs, no changes to peer Bridges. */
  preview: boolean;
  /** Current names of the outside sources mentioned anywhere in this response, by server id. */
  sourceNames: Record<string, string>;
  /** Live runtime state per configured watcher id. */
  watcherStates?: Record<string, HelmWatcherStatus>;
}

export type HelmAutonomy = "propose" | "routine";

export type HelmWatcherFireOn = "change" | "exit_code";

export type HelmWatcherOutcome = "baseline" | "unchanged" | "changed" | "quiet" | "fired" | "stopped" | "error";

/** Per-Bridge model-free check command that wakes Helm on real external changes. */
export interface HelmWatcher {
  id: string;
  name: string;
  enabled: boolean;
  /** Executable then arguments, run without a shell (same contract as trigger checks). */
  command: string[];
  cwd?: string;
  intervalMinutes: number;
  fireOn: HelmWatcherFireOn;
  /** Optional short note telling Helm what this watcher checks. */
  prompt?: string;
}

export interface HelmWatcherStatus {
  lastCheckedAt?: string;
  lastOutcome?: HelmWatcherOutcome;
  lastFiredAt?: string;
  lastError?: string;
}

/** One fired watcher event persisted until an event look consumes it. */
export interface HelmWatcherEvent {
  id: string;
  watcherId: string;
  watcherName: string;
  prompt?: string;
  at: string;
  outcome: "changed" | "fired" | "manual";
  exitCode: number;
  stdout: string;
  stderr?: string;
}

export interface HelmWatcherTestResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  outcome: "baseline" | "unchanged" | "changed" | "quiet" | "fired";
  wouldFire: boolean;
  stop?: boolean;
  durationMs: number;
}

export interface HelmPeer {
  id: string;
  label: string;
  /** Base URL of the peer Bridge's API, e.g. http://100.x.y.z:3333 */
  apiUrl: string;
  /** Where links to the peer open, e.g. https://pc.example.ts.net */
  webUrl: string;
}

/** An MCP server Helm's looks may read, and which of its tools. */
export interface HelmSourceSelection {
  serverId: string;
  tools: string[];
}

export interface HelmThinkerSettings {
  enabled: boolean;
  /** Local times, "HH:MM". */
  times: string[];
  autonomy: HelmAutonomy;
  peers: HelmPeer[];
  /** Day of the week (0 = Sunday) whose last scheduled run re-reads everything. */
  rebuildWeekday: number;
  /** This Bridge's name in briefs. */
  label: string;
  /** Outside sources the looks may read: read-only tools of MCP servers configured here. */
  sources: HelmSourceSelection[];
  /** Per-Bridge event watchers configured by the user. */
  watchers: HelmWatcher[];
}

export const HELM_THINKER_DEFAULTS: HelmThinkerSettings = {
  enabled: true,
  times: ["08:00", "18:00"],
  autonomy: "routine",
  peers: [],
  rebuildWeekday: 0,
  label: "This Bridge",
  sources: [],
  watchers: [],
};

export const HELM_MAX_SOURCES = 6;
export const HELM_MAX_SOURCE_TOOLS = 20;
export const HELM_MAX_WATCHERS = 8;
export const HELM_WATCHER_MAX_ARGS = 64;
export const HELM_WATCHER_MAX_ARG_CHARS = 4096;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const PEER_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const WATCHER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;

function fail(message: string): never {
  throw new Error(message);
}

function validUrl(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 300) fail(`${field} must be a URL`);
  let url: URL;
  try { url = new URL(value); } catch { fail(`${field} must be a URL`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") fail(`${field} must use http or https`);
  if (url.username || url.password) fail(`${field} must not contain credentials`);
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** Validates a settings patch. Throws with a user-facing message. */
export function validateHelmThinkerSettingsPatch(input: unknown): Partial<HelmThinkerSettings> {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("Settings must be an object");
  const raw = input as Record<string, unknown>;
  const patch: Partial<HelmThinkerSettings> = {};
  for (const key of Object.keys(raw)) {
    if (!(key in HELM_THINKER_DEFAULTS)) fail(`Unknown setting: ${key}`);
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") fail("enabled must be true or false");
    patch.enabled = raw.enabled;
  }
  if (raw.times !== undefined) {
    if (!Array.isArray(raw.times) || raw.times.length > 6) fail("times must be a list of up to 6 times");
    const times = [...new Set(raw.times.map((time) => {
      if (typeof time !== "string" || !TIME_RE.test(time.trim())) fail("Each time must look like 08:00");
      return time.trim();
    }))].sort();
    patch.times = times;
  }
  if (raw.autonomy !== undefined) {
    if (raw.autonomy !== "propose" && raw.autonomy !== "routine") fail("autonomy must be propose or routine");
    patch.autonomy = raw.autonomy;
  }
  if (raw.rebuildWeekday !== undefined) {
    if (typeof raw.rebuildWeekday !== "number" || !Number.isInteger(raw.rebuildWeekday) || raw.rebuildWeekday < -1 || raw.rebuildWeekday > 6) {
      fail("rebuildWeekday must be 0–6, or -1 for never");
    }
    patch.rebuildWeekday = raw.rebuildWeekday;
  }
  if (raw.label !== undefined) {
    if (typeof raw.label !== "string" || !raw.label.trim() || raw.label.length > 40) fail("label must be a short name");
    patch.label = raw.label.trim();
  }
  if (raw.peers !== undefined) {
    if (!Array.isArray(raw.peers) || raw.peers.length > 4) fail("peers must be a list of up to 4 Bridges");
    const seen = new Set<string>(["local"]);
    patch.peers = raw.peers.map((peer, index) => {
      if (!peer || typeof peer !== "object") fail(`Peer ${index + 1} must be an object`);
      const value = peer as Record<string, unknown>;
      const id = typeof value.id === "string" ? value.id.trim().toLowerCase() : "";
      if (!PEER_ID_RE.test(id)) fail(`Peer ${index + 1} needs a short id (letters, digits, dashes)`);
      if (seen.has(id)) fail(`Peer id ${id} is used twice`);
      seen.add(id);
      const label = typeof value.label === "string" && value.label.trim() ? value.label.trim().slice(0, 40) : id;
      return { id, label, apiUrl: validUrl(value.apiUrl, `Peer ${id} API URL`), webUrl: validUrl(value.webUrl ?? value.apiUrl, `Peer ${id} web URL`) };
    });
  }
  if (raw.sources !== undefined) {
    if (!Array.isArray(raw.sources) || raw.sources.length > HELM_MAX_SOURCES) fail(`sources must be a list of up to ${HELM_MAX_SOURCES} servers`);
    const seen = new Set<string>();
    patch.sources = raw.sources.flatMap((source, index) => {
      if (!source || typeof source !== "object") fail(`Source ${index + 1} must be an object`);
      const value = source as Record<string, unknown>;
      const serverId = typeof value.serverId === "string" ? value.serverId.trim() : "";
      if (!serverId || serverId.length > 100) fail(`Source ${index + 1} needs a serverId`);
      if (seen.has(serverId)) fail(`Source ${serverId} is listed twice`);
      seen.add(serverId);
      if (!Array.isArray(value.tools) || value.tools.length > HELM_MAX_SOURCE_TOOLS) fail(`Source ${index + 1} needs a list of up to ${HELM_MAX_SOURCE_TOOLS} tools`);
      const tools = [...new Set(value.tools.map((tool) => {
        if (typeof tool !== "string" || !tool.trim() || tool.length > 128) fail(`Source ${index + 1} has a tool name that is not valid`);
        return tool.trim();
      }))];
      return tools.length ? [{ serverId, tools }] : [];
    });
  }
  if (raw.watchers !== undefined) {
    if (!Array.isArray(raw.watchers) || raw.watchers.length > HELM_MAX_WATCHERS) {
      fail(`watchers must be a list of up to ${HELM_MAX_WATCHERS} watchers`);
    }
    const seen = new Set<string>();
    patch.watchers = raw.watchers.map((watcher, index) => {
      if (!watcher || typeof watcher !== "object" || Array.isArray(watcher)) {
        fail(`Watcher ${index + 1} must be an object`);
      }
      const value = watcher as Record<string, unknown>;
      const id = typeof value.id === "string" ? value.id.trim().toLowerCase() : "";
      if (!WATCHER_ID_RE.test(id)) fail(`Watcher ${index + 1} needs a short id (letters, digits, dashes)`);
      if (seen.has(id)) fail(`Watcher id ${id} is used twice`);
      seen.add(id);
      const name = typeof value.name === "string" ? value.name.trim() : "";
      if (!name || name.length > 80) fail(`Watcher ${id} needs a short name (up to 80 characters)`);
      const enabled = value.enabled === undefined ? true : value.enabled;
      if (typeof enabled !== "boolean") fail(`Watcher ${id}: enabled must be true or false`);
      const command = value.command;
      if (
        !Array.isArray(command)
        || command.length === 0
        || command.length > HELM_WATCHER_MAX_ARGS
        || command.some((part) => typeof part !== "string" || !part.trim() || part.length > HELM_WATCHER_MAX_ARG_CHARS)
      ) {
        fail(`Watcher ${id}: command must be 1–${HELM_WATCHER_MAX_ARGS} non-empty arguments`);
      }
      const args = command.map((part) => (part as string).trim());
      if (args[0]!.startsWith("-")) fail(`Watcher ${id}: command must start with an executable`);
      let cwd: string | undefined;
      if (value.cwd !== undefined && value.cwd !== "") {
        if (typeof value.cwd !== "string" || !value.cwd.trim() || value.cwd.length > 500) {
          fail(`Watcher ${id}: cwd must be a valid path`);
        }
        const trimmedCwd = value.cwd.trim();
        if (!trimmedCwd.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(trimmedCwd)) {
          fail(`Watcher ${id}: cwd must be an absolute path`);
        }
        cwd = trimmedCwd;
      }
      const interval = Number(value.intervalMinutes);
      if (typeof value.intervalMinutes !== "number" || !Number.isInteger(interval) || interval < 1 || interval > 1440) {
        fail(`Watcher ${id}: intervalMinutes must be an integer from 1 to 1440`);
      }
      const fireOn = value.fireOn ?? "change";
      if (fireOn !== "change" && fireOn !== "exit_code") {
        fail(`Watcher ${id}: fireOn must be change or exit_code`);
      }
      let prompt: string | undefined;
      if (value.prompt !== undefined && value.prompt !== "") {
        if (typeof value.prompt !== "string" || value.prompt.trim().length > 600) {
          fail(`Watcher ${id}: prompt must be up to 600 characters`);
        }
        prompt = value.prompt.trim();
      }
      return {
        id,
        name,
        enabled,
        command: args,
        ...(cwd ? { cwd } : {}),
        intervalMinutes: interval,
        fireOn,
        ...(prompt ? { prompt } : {}),
      };
    });
  }
  return patch;
}

/** The next scheduled time after `from`, in the server's local time. */
export function nextScheduledRun(times: readonly string[], from: Date): Date | null {
  let best: Date | null = null;
  for (const time of times) {
    const match = TIME_RE.exec(time);
    if (!match) continue;
    const candidate = new Date(from);
    candidate.setHours(Number(match[1]), Number(match[2]), 0, 0);
    if (candidate.getTime() <= from.getTime()) candidate.setDate(candidate.getDate() + 1);
    if (!best || candidate < best) best = candidate;
  }
  return best;
}

/** The latest scheduled time at or before `from`. */
export function previousScheduledRun(times: readonly string[], from: Date): Date | null {
  let best: Date | null = null;
  for (const time of times) {
    const match = TIME_RE.exec(time);
    if (!match) continue;
    const candidate = new Date(from);
    candidate.setHours(Number(match[1]), Number(match[2]), 0, 0);
    if (candidate.getTime() > from.getTime()) candidate.setDate(candidate.getDate() - 1);
    if (!best || candidate > best) best = candidate;
  }
  return best;
}

/** True when `at` is the last scheduled slot of the rebuild weekday. */
export function isRebuildSlot(times: readonly string[], at: Date, rebuildWeekday: number): boolean {
  if (rebuildWeekday < 0 || at.getDay() !== rebuildWeekday) return false;
  const last = [...times].filter((time) => TIME_RE.test(time)).sort().at(-1);
  if (!last) return false;
  const [hours, minutes] = last.split(":").map(Number);
  return at.getHours() === hours && at.getMinutes() === minutes;
}
