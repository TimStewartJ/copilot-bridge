import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { HELM_PIN_IMPORT_BATCH, isHelmPinId } from "../../shared/helm-pins";
import { API_BASE } from "../api";
import { queryClient } from "../queryClient";
import { fetchHelmPins, importHelmPins, putHelmPin, refreshHelmState, type HelmConversation } from "./helm-api";

// Preview paths share an origin with production but must not import its pins.
const PREFIX = `bridge:helm-pins:${API_BASE}:`;
const IMPORTED = `${PREFIX}imported`;
export const helmPinsQueryKey = ["helm", "pins"] as const;

export function helmPinLabel(pinned: boolean) {
  return pinned ? "Unpin from Helm multi-view" : "Pin to Helm multi-view";
}

async function importBrowserPins() {
  const pins: Array<[string, number]> = [];
  try {
    const storage = window.localStorage;
    if (!storage || storage.getItem(IMPORTED)) return;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const id = key.slice(PREFIX.length);
      const time = Number(storage.getItem(key));
      if (isHelmPinId(id) && Number.isSafeInteger(time) && time > 0) pins.push([id, time]);
    }
  } catch (error) {
    console.warn("Cannot read old browser pins. Using shared Helm pins.", error);
    return;
  }
  if (!pins.length) return;
  pins.sort(([a, first], [b, second]) => first - second || a.localeCompare(b));
  for (let i = 0; i < pins.length; i += HELM_PIN_IMPORT_BATCH) {
    await importHelmPins(pins.slice(i, i + HELM_PIN_IMPORT_BATCH).map(([id]) => id));
  }
  try {
    window.localStorage.setItem(IMPORTED, "1");
  } catch (error) {
    console.warn("Could not mark Helm pins imported. Re-importing is safe.", error);
  }
}

// A status event can cancel the first read, but not the import it is waiting for.
let imported: Promise<void> | undefined;
async function loadPins({ signal }: { signal: AbortSignal }) {
  imported ??= importBrowserPins().catch((error) => {
    imported = undefined;
    throw error;
  });
  await imported;
  return fetchHelmPins(signal);
}

export async function refreshHelmPins() {
  const filter = { queryKey: helmPinsQueryKey };
  // Invalidation alone reuses an in-flight first read, even one older than the event.
  if (!queryClient.getQueryData(helmPinsQueryKey)) await queryClient.cancelQueries(filter);
  await queryClient.invalidateQueries(filter);
  await refreshHelmState(queryClient);
}

export function useHelmPins() {
  const query = useQuery({
    queryKey: helmPinsQueryKey,
    queryFn: loadPins,
    staleTime: Infinity,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  }, queryClient);
  const ids = useMemo(() => new Set(query.data), [query.data]);
  const [saving, setSaving] = useState(false);
  const ready = query.data !== undefined;
  const error = query.isError ? "Couldn't refresh Helm pins. Reload to retry." : null;

  const setPin = async (id: string, pinned: boolean) => {
    setSaving(true);
    try {
      // A lost acknowledgement need not mean a lost write.
      await putHelmPin(id, pinned).finally(refreshHelmPins);
      if (queryClient.getQueryState(helmPinsQueryKey)?.status === "error") {
        throw new Error("Pin saved, but the list couldn't refresh. Reload to retry.");
      }
    } finally {
      setSaving(false);
    }
  };
  return { ids, ready, error, disabled: !ready || saving, setPin };
}

/** Fixed pin order, then the remaining automatic panes in Helm's own order. */
export function helmPaneIds(open: readonly HelmConversation[] | undefined, pins: ReadonlySet<string>) {
  const ids = new Set(pins);
  for (const conversation of open ?? []) ids.add(conversation.sessionId);
  return ids;
}
