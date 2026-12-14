// What Helm shows right now, shared with the app shell (read state, voice, hands-free).
import { useSyncExternalStore } from "react";

export interface HelmScreen {
  /** The pane the user is working in; null on the phone overview or when Helm is off screen. */
  focusedId: string | null;
  /** Conversations whose chat is rendered, so their hands-free dock is on screen. */
  visibleIds: readonly string[];
  /** The fresh Helm composer (no conversation yet) is on screen. */
  draftVisible: boolean;
}

export function composerLeaveWarning(root: ParentNode | undefined): string | null {
  return root?.querySelector?.("[data-draft-in-flight]")
    ? "Finish recording or send or remove the attachment first."
    : null;
}

const EMPTY: HelmScreen = { focusedId: null, visibleIds: [], draftVisible: false };

let screen: HelmScreen = EMPTY;
const listeners = new Set<() => void>();

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

export function updateHelmScreen(patch: Partial<HelmScreen>): void {
  const next = { ...screen, ...patch };
  if (next.focusedId === screen.focusedId && next.draftVisible === screen.draftVisible
    && sameIds(next.visibleIds, screen.visibleIds)) return;
  screen = next;
  for (const listener of listeners) listener();
}

/** Called when Helm leaves the screen, so nothing still counts as seen there. */
export function clearHelmScreen(): void {
  updateHelmScreen(EMPTY);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useHelmScreen(): HelmScreen {
  return useSyncExternalStore(subscribe, () => screen, () => EMPTY);
}
