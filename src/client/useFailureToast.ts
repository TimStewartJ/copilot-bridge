import { useCallback } from "react";
import { useToast } from "./useToast";

/** Says that something the user asked for did not happen, with the reason when there is one. */
export function useFailureToast(): (title: string, cause?: unknown) => void {
  const { showToast } = useToast();
  return useCallback((title, cause) => {
    showToast({ tone: "error", title, description: cause === undefined ? undefined : cause instanceof Error ? cause.message : String(cause) });
  }, [showToast]);
}
