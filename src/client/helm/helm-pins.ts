import { useEffect, useState } from "react";
import { API_BASE } from "../api";
import type { HelmConversation } from "./helm-api";

// Preview paths share an origin with production. Each chat gets its own key for concurrent tabs.
const PREFIX = `bridge:helm-pins:${API_BASE}:`;
const fullSessionId = /^[a-f0-9-]{36}$/i;

export function helmPinLabel(pinned: boolean) {
  return pinned ? "Unpin from Helm multi-view" : "Pin to Helm multi-view";
}

function readPins() {
  const pins: Array<[string, number]> = [];
  try {
    const storage = window.localStorage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const id = key.slice(PREFIX.length);
      const time = Number(storage.getItem(key));
      if (fullSessionId.test(id) && Number.isSafeInteger(time) && time > 0) pins.push([id, time]);
    }
  } catch {
    return { ids: new Set<string>(), error: "Allow browser storage to use multi-view pins." };
  }
  pins.sort(([a, first], [b, second]) => first - second || a.localeCompare(b));
  return { ids: new Set(pins.map(([id]) => id)), error: null };
}

export function useHelmPins() {
  const [pins, setPins] = useState(readPins);
  useEffect(() => {
    const refresh = () => setPins(readPins());
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(PREFIX)) refresh();
    };
    window.addEventListener(PREFIX, refresh);
    window.addEventListener("storage", changed);
    return () => {
      window.removeEventListener(PREFIX, refresh);
      window.removeEventListener("storage", changed);
    };
  }, []);
  return pins;
}

export function setHelmPin(id: string, pinned: boolean): void {
  if (!fullSessionId.test(id)) throw new Error("This chat has no valid session ID.");
  try {
    const storage = window.localStorage;
    const key = PREFIX + id;
    if (pinned) {
      const time = Number(storage.getItem(key));
      if (!Number.isSafeInteger(time) || time <= 0) storage.setItem(key, String(Date.now()));
    } else storage.removeItem(key);
  } catch {
    throw new Error("Couldn't save pins. Check browser storage and retry.");
  }
  window.dispatchEvent(new Event(PREFIX));
}

/** Fixed pin order, then the remaining automatic panes in Helm's own order. */
export function helmPaneIds(open: readonly HelmConversation[] | undefined, pins: ReadonlySet<string>) {
  const ids = new Set(pins);
  for (const conversation of open ?? []) ids.add(conversation.sessionId);
  return ids;
}
