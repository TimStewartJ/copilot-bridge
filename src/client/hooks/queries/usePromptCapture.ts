import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { PromptCapture, PromptCaptureRequest } from "../../../shared/prompt-inspector.js";
import { capturePrompt } from "../../prompt-inspector-api";

/** Runs one capture at a time; `context` is what else the prompt depends on, such as settings. */
export function usePromptCapture(request: PromptCaptureRequest, context: string, onCaptured: (capture: PromptCapture) => void) {
  const key = JSON.stringify([request, context]);
  const active = useRef<AbortController | null>(null);
  const [result, setResult] = useState<{ capture: PromptCapture; key: string } | null>(null);
  const { mutate, reset, isPending, error, submittedAt } = useMutation({
    mutationFn: (run: { request: PromptCaptureRequest; signal: AbortSignal }) => capturePrompt(run.request, run.signal),
    // The Bridge may be on this computer, so being offline must not hold the request back.
    networkMode: "always",
  });

  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
    reset();
  }, [reset]);

  // Runs when the choices or their context change, and on unmount.
  useEffect(() => cancel, [cancel, key]);

  const run = () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    mutate({ request, signal: controller.signal }, {
      onSuccess: (capture) => {
        setResult({ capture, key });
        onCaptured(capture);
      },
      onSettled: () => {
        if (active.current === controller) active.current = null;
      },
    });
  };

  return {
    run,
    cancel,
    isPending,
    error,
    startedAt: submittedAt ? new Date(submittedAt).toISOString() : undefined,
    capture: result?.capture ?? null,
    isStale: result !== null && result.key !== key,
  };
}
