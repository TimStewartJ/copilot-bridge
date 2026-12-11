// How open Helms share the screen: grid shape, which fit, their colours and their states.
import type { HelmBriefMode } from "../../shared/helm-settings";
import { IDENTITY_COLORS, type IdentityColor } from "../design/identity";
import type { HelmConversation } from "./helm-api";

/** Most Helms shown side by side; the rest wait in a strip beneath the grid. */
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

export type HelmPaneStatus = "waiting" | "listening" | "working" | "stalled" | "unread" | "idle";

export type PaneActivity = Pick<HelmConversation, "sessionId" | "lastActiveAt" | "lastReplyAt" | "waiting" | "handsFree" | "replying"> & { stalled?: boolean };

export function helmPaneStatus(conversation: PaneActivity, unread: boolean): HelmPaneStatus {
  if (conversation.waiting) return "waiting";
  if (conversation.stalled) return "stalled";
  if (conversation.handsFree) return "listening";
  if (conversation.replying) return "working";
  return unread ? "unread" : "idle";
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
  options: { focusedId: string | null; pins?: ReadonlySet<string>; isUnread: (conversation: T) => boolean; max?: number },
): { grid: T[]; overflow: T[] } {
  const max = options.max ?? HELM_GRID_MAX;
  if (open.length <= max) return { grid: [...open], overflow: [] };
  const rank = (conversation: T): number => {
    if (conversation.sessionId === options.focusedId) return -1;
    if (options.pins?.has(conversation.sessionId)) return 0;
    const status = helmPaneStatus(conversation, options.isUnread(conversation));
    return status === "waiting" ? 1 : status === "idle" ? 3 : 2;
  };
  const chosen = new Set([...open]
    .sort((a, b) => rank(a) - rank(b) || (options.pins?.has(a.sessionId) ? 0 : Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt)))
    .slice(0, max)
    .map((conversation) => conversation.sessionId));
  return {
    grid: open.filter((conversation) => chosen.has(conversation.sessionId)),
    overflow: open.filter((conversation) => !chosen.has(conversation.sessionId)),
  };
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
