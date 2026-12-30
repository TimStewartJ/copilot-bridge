import { useCallback, useMemo, useState } from "react";
import { useMutation, useQuery, type QueryClient } from "@tanstack/react-query";
import { HELM_PIN_IMPORT_BATCH, isHelmPinId } from "../../shared/helm-pins";
import { API_BASE } from "../api";
import { queryClient } from "../queryClient";
import { fetchHelmPins, helmStateQueryKey, importHelmPins, moveHelmPinToTop, putHelmPin, refreshHelmState, swapHelmPins, upsertOpen, type HelmConversation, type HelmState } from "./helm-api";

// Preview paths share an origin with production but must not import its pins.
const PREFIX = `bridge:helm-pins:${API_BASE}:`;
const IMPORTED = `${PREFIX}imported`;
export const helmPinsQueryKey = ["helm", "pins"] as const;

export function helmPinLabel(pinned: boolean) {
  return pinned ? "Unpin from Multiview" : "Pin to Multiview";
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
  const pins = await fetchHelmPins(signal);
  const known = queryClient.getQueryData<string[]>(helmPinsQueryKey);
  // Another device's new Helm chat would show as unavailable until Helm's state names it.
  if (known && pins.some((id) => !known.includes(id))) await refreshHelmState(queryClient);
  return pins;
}

const MOVES = { mutationKey: ["helm", "pins", "move"] };

export async function refreshHelmPins() {
  const filter = { queryKey: helmPinsQueryKey };
  // Invalidation alone reuses an in-flight first read, even one older than the event.
  if (!queryClient.getQueryData(helmPinsQueryKey)) await queryClient.cancelQueries(filter);
  // A list read between two moves would undo the second; the last one refreshes it.
  if (!queryClient.isMutating(MOVES)) await queryClient.invalidateQueries(filter);
  await refreshHelmState(queryClient);
}

/** Shows a Helm chat the server has just opened, without waiting for a refetch to name it. */
export async function showInMultiview(client: QueryClient, conversation: HelmConversation) {
  // A read that started before the chat existed must not take it out again.
  await Promise.all([
    client.cancelQueries({ queryKey: helmStateQueryKey }),
    queryClient.cancelQueries({ queryKey: helmPinsQueryKey }),
  ]);
  // Named even if Helm's state failed to load, or the pin below would show as an unavailable chat.
  client.setQueryData<HelmState>(helmStateQueryKey, (previous) =>
    upsertOpen(previous ?? { current: null, open: [], resumable: null, recent: [] }, conversation));
  queryClient.setQueryData<string[]>(helmPinsQueryKey, (previous) =>
    previous && !previous.includes(conversation.sessionId) ? [conversation.sessionId, ...previous] : previous);
  void refreshHelmPins();
}

type Rearrangement = { swap: readonly [string, string] } | { top: string };

function rearrange(pins: readonly string[], move: Rearrangement): string[] {
  if ("top" in move) return [move.top, ...pins.filter((id) => id !== move.top)];
  const [a, b] = move.swap;
  return pins.map((id) => id === a ? b : id === b ? a : id);
}

/** Moves chats in Multiview's shared order, shown here before the server has answered. */
export function useRearrangePins(onError: (error: unknown) => void) {
  return useMutation({
    ...MOVES,
    mutationFn: (move: Rearrangement) => "top" in move ? moveHelmPinToTop(move.top) : swapHelmPins(...move.swap),
    // One at a time, so two quick moves reach the server in the order they were made.
    scope: { id: "helm-pins" },
    onMutate: async (move) => {
      await queryClient.cancelQueries({ queryKey: helmPinsQueryKey });
      queryClient.setQueryData<string[]>(helmPinsQueryKey, (pins) => pins && rearrange(pins, move));
    },
    onError,
    // Not awaited: a pin changed while this read ran would count as a move and skip its own.
    onSettled: () => {
      if (queryClient.isMutating(MOVES) === 1) void queryClient.invalidateQueries({ queryKey: helmPinsQueryKey });
    },
  }, queryClient).mutate;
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

  const setPin = useCallback(async (id: string, pinned: boolean) => {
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
  }, []);
  return { ids, ready, error, disabled: !ready || saving, setPin };
}
