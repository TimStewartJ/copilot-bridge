// How open Helms share the screen: grid shape, which fit, their colours and their states.
import type { HelmBriefMode } from "../../shared/helm-settings";
import { IDENTITY_COLORS, type IdentityColor } from "../design/identity";
import type { HelmConversation } from "./helm-api";

/** When the chats outnumber the slots, the last slot holds the overflow list. */
export const HELM_GRID_MAX = 6;

const HELM_BRIEF_FOLD_AT = 4;

export type HelmPagePane = "brief" | "talk";

/** The page and the brief's read timer must agree, even when the brief is cached. */
export function isHelmBriefVisible({ pane, wide, openCount, mode = "auto" }: {
  pane: HelmPagePane | null;
  wide: boolean;
  openCount: number;
  mode: HelmBriefMode | undefined;
}): boolean {
  if (!wide || pane === null) return pane === "brief";
  if (mode !== "auto") return mode === "expanded";
  return pane === "brief" || openCount < HELM_BRIEF_FOLD_AT;
}

export type HelmPaneStatus = "waiting" | "listening" | "working" | "stalled" | "unread" | "watching" | "idle";

export type PaneActivity = Pick<HelmConversation, "sessionId" | "lastActiveAt" | "lastReplyAt" | "waiting" | "handsFree" | "replying" | "triggerActive"> & { stalled?: boolean };

export function helmPaneStatus(conversation: PaneActivity, unread: boolean): HelmPaneStatus {
  if (conversation.waiting) return "waiting";
  if (conversation.stalled) return "stalled";
  if (conversation.handsFree) return "listening";
  if (conversation.replying) return "working";
  if (unread) return "unread";
  return conversation.triggerActive ? "watching" : "idle";
}

/** Each Helm keeps the colour its id prefers unless an older open Helm already has it. */
export function helmColors(open: readonly Pick<HelmConversation, "sessionId">[]): Map<string, IdentityColor> {
  const colors = new Map<string, IdentityColor>();
  const taken = new Set<IdentityColor>();
  for (const { sessionId } of open) {
    let hash = 0;
    for (let index = 0; index < sessionId.length; index++) hash = (hash * 31 + sessionId.charCodeAt(index)) >>> 0;
    let pick = hash % IDENTITY_COLORS.length;
    for (let step = 0; step < IDENTITY_COLORS.length && taken.has(IDENTITY_COLORS[pick]!); step++) {
      pick = (pick + 1) % IDENTITY_COLORS.length;
    }
    const color = IDENTITY_COLORS[pick]!;
    taken.add(color);
    colors.set(sessionId, color);
  }
  return colors;
}

/** Focus and pins reserve places before automatic panes compete on activity. */
export function splitHelmGrid<T extends PaneActivity>(
  open: readonly T[],
  options: { focusedId: string | null; pins: ReadonlySet<string>; isUnread: (conversation: T) => boolean; order?: readonly string[]; phone?: boolean },
): { grid: T[]; overflow: T[]; automaticTarget?: T } {
  const positions = new Map(options.order?.map((id, index) => [id, index]));
  const position = (pane: T) => positions.get(pane.sessionId) ?? positions.size;
  const ordered = [...open].sort((a, b) => position(a) - position(b));
  if (options.phone || open.length <= HELM_GRID_MAX) return { grid: ordered, overflow: [] };
  const rank = (conversation: T): number => {
    if (conversation.sessionId === options.focusedId) return -1;
    if (options.pins.has(conversation.sessionId)) return 0;
    const status = helmPaneStatus(conversation, options.isUnread(conversation));
    return status === "waiting" ? 1 : status === "idle" ? 4 : status === "watching" ? 3 : 2;
  };
  const manual = open.some(pane => positions.has(pane.sessionId));
  const priority = manual ? ordered : [...open].sort((a, b) =>
    rank(a) - rank(b) || (options.pins.has(a.sessionId) ? 0 : Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt)));
  const chosen = new Set(priority.slice(0, HELM_GRID_MAX - 1));
  const grid = ordered.filter(pane => chosen.has(pane));
  const overflow = ordered.filter(pane => !chosen.has(pane));
  if (!manual) overflow.sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting));
  // Prefer an unpinned, unfocused, idle pane; on a tie use the slot beside the list.
  const replaceable = (pane: T) => {
    const status = helmPaneStatus(pane, options.isUnread(pane));
    return (options.pins.has(pane.sessionId) ? 0 : 6) + (pane.sessionId === options.focusedId ? 0 : 3)
      + (status === "idle" ? 2 : status === "waiting" ? 0 : 1);
  };
  return { grid, overflow, automaticTarget: grid.reduce((a, b) => replaceable(a) > replaceable(b) ? a : b) };
}

/** Grid classes for a count of panes; odd counts give the first pane a double-height slot. */
export function helmGridClass(count: number, briefCollapsed: boolean): string {
  switch (count) {
    case 0:
    case 1: return "grid-cols-1";
    case 2: return "grid-cols-2";
    case 3: return `${briefCollapsed ? "grid-cols-2" : "grid-cols-[1.35fr_1fr]"} grid-rows-2 [&>*:first-child]:row-span-2`;
    case 4: return "grid-cols-2 grid-rows-2";
    case 5: return "grid-cols-[1.3fr_1fr_1fr] grid-rows-2 [&>*:first-child]:row-span-2";
    default: return "grid-cols-3 grid-rows-2";
  }
}

/** Phone overview tiles: two tall ones, one wide over two, then two columns. */
export function helmTileGridClass(count: number): string {
  if (count <= 2) return "grid-cols-1 auto-rows-[minmax(13rem,1fr)]";
  if (count === 3) return "grid-cols-2 auto-rows-[11rem] [&>*:first-child]:col-span-2";
  return "grid-cols-2 auto-rows-[11rem]";
}
