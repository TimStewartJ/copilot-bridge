// What Helm shows right now, shared with the app shell (read state, voice input).
import { useSyncExternalStore } from "react";

export interface HelmScreen {
  /** The pane the user is working in; null on the phone overview or when Helm is off screen. */
  focusedId: string | null;
  /** The fresh Helm composer (no conversation yet) is on screen. */
  draftVisible: boolean;
  /** The brief is open over the chats, which are then not being read. */
  briefOpen: boolean;
}

export function composerLeaveWarning(root: ParentNode | undefined): string | null {
  return root?.querySelector?.("[data-draft-in-flight]")
    ? "Finish recording or send or remove the attachment first."
    : null;
}

const EMPTY: HelmScreen = { focusedId: null, draftVisible: false, briefOpen: false };

let screen: HelmScreen = EMPTY;
const listeners = new Set<() => void>();

export function updateHelmScreen(patch: Partial<HelmScreen>): void {
  const next = { ...screen, ...patch };
  if (next.focusedId === screen.focusedId && next.draftVisible === screen.draftVisible && next.briefOpen === screen.briefOpen) return;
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

export const readHelmScreen = (): HelmScreen => screen;

export function useHelmScreen(): HelmScreen {
  return useSyncExternalStore(subscribe, readHelmScreen, () => EMPTY);
}
