// How open Helms share the screen: grid shape, which fit, their colours and their states.
import { IDENTITY_COLORS, type IdentityColor } from "../design/identity";
import type { HelmConversation } from "./helm-api";

/** When the chats outnumber the slots, the last slot holds the overflow list. */
export const HELM_GRID_MAX = 6;

export type HelmPaneStatus = "waiting" | "working" | "stalled" | "unread" | "returned" | "watching" | "idle";

export type PaneActivity = Pick<HelmConversation, "sessionId" | "lastActiveAt" | "lastReplyAt" | "waiting" | "replying" | "triggerActive"> & { stalled?: boolean; returned?: boolean };

export function helmPaneStatus(conversation: PaneActivity, unread: boolean): HelmPaneStatus {
  if (conversation.waiting) return "waiting";
  if (conversation.stalled) return "stalled";
  if (conversation.replying) return "working";
  if (unread) return "unread";
  if (conversation.returned) return "returned";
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

/** The first chats fill the grid and the rest overflow. `keep` never leaves the grid. */
export function splitHelmGrid<T extends Pick<PaneActivity, "sessionId">>(
  open: readonly T[], options: { keep?: ReadonlySet<string>; phone?: boolean } = {},
): { grid: readonly T[]; overflow: readonly T[] } {
  if (options.phone || open.length <= HELM_GRID_MAX) return { grid: open, overflow: [] };
  const kept = (pane: T) => options.keep?.has(pane.sessionId) ?? false;
  const chosen = new Set([...open].sort((a, b) => Number(kept(b)) - Number(kept(a))).slice(0, HELM_GRID_MAX - 1));
  return { grid: open.filter(pane => chosen.has(pane)), overflow: open.filter(pane => !chosen.has(pane)) };
}

/** Grid classes for a count of panes; odd counts give the first pane a double-height slot. */
export function helmGridClass(count: number): string {
  switch (count) {
    case 0:
    case 1: return "grid-cols-1";
    case 2: return "grid-cols-2";
    case 3: return "grid-cols-2 grid-rows-2 [&>*:first-child]:row-span-2";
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
