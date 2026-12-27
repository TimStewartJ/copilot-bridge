// The Multiview arrangement, kept on the server so that every device and load shows the same one.
import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { clearHelmOrder, helmStateQueryKey, swapHelmOrder, useHelmStateQuery, type HelmState } from "./helm-api";

const NONE: readonly string[] = [];

export function useHelmOrder(onError: (error: unknown) => void) {
  const queryClient = useQueryClient();
  const saved = useHelmStateQuery().data?.order ?? NONE;
  // This device's own changes, shown until the server has stored the last of them.
  const [pending, setPending] = useState<readonly string[] | null>(null);
  const order = pending ?? saved;
  const last = useRef<Promise<unknown>>(Promise.resolve());

  const save = useCallback(async (next: readonly string[], write: () => Promise<string[]>) => {
    setPending(next);
    // One at a time, so two quick swaps reach the server in the order they were made.
    const result = last.current.then(write);
    const settled = result.catch(() => undefined);
    last.current = settled;
    try {
      const stored = await result;
      // A read that started before this write must not put the old order back.
      await queryClient.cancelQueries({ queryKey: helmStateQueryKey });
      queryClient.setQueryData<HelmState>(helmStateQueryKey, (previous) => previous && { ...previous, order: stored });
    } catch (error) {
      onError(error);
    } finally {
      if (last.current === settled) setPending(null);
      void queryClient.invalidateQueries({ queryKey: helmStateQueryKey });
    }
  }, [queryClient, onError]);

  /** `shown` is every chat in Multiview, for those that have no saved place yet. */
  const swap = useCallback((shown: readonly string[], a: string, b: string) => {
    const next = [...new Set([...order, ...shown])].map((id) => id === a ? b : id === b ? a : id);
    return save(next, () => swapHelmOrder(a, b));
  }, [order, save]);
  const reset = useCallback(() => save(NONE, clearHelmOrder), [save]);
  return { order, swap, reset };
}
