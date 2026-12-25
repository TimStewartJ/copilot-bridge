import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { useFailureToast } from "../useFailureToast";

/** A wait shorter than this shows no spinner, which would only flicker. */
export const PRESS_BUSY_DELAY_MS = 250;

type PressEvent = MouseEvent<HTMLButtonElement>;

/** Says that work a control started has failed, when the screen did not catch it itself. */
function useReportFailure() {
  const showFailure = useFailureToast();
  return useCallback((cause: unknown) => {
    if (cause instanceof DOMException && cause.name === "AbortError") return;
    showFailure("That didn't work", cause);
  }, [showFailure]);
}

/** A button's spinner, double-click guard and failure toast, for the promise `onClick` returns. */
export function usePress(onClick: ((event: PressEvent) => unknown) | undefined, busy = false) {
  const reportFailure = useReportFailure();
  const [waiting, setWaiting] = useState(false);
  const running = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // `busy` and a returned promise can overlap, and the spinner stays until both have ended.
  const work = useRef(0);

  const begin = useCallback(() => {
    work.current += 1;
    if (work.current === 1) timer.current = setTimeout(() => setWaiting(true), PRESS_BUSY_DELAY_MS);
  }, []);
  const end = useCallback(() => {
    work.current -= 1;
    if (work.current > 0) return;
    clearTimeout(timer.current);
    setWaiting(false);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!busy) return;
    begin();
    return end;
  }, [busy, begin, end]);

  const press = (event: PressEvent) => {
    if (running.current || busy) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const result = onClick?.(event);
    if (!(result instanceof Promise)) return;
    running.current = true;
    begin();
    void result.catch(reportFailure).finally(() => {
      running.current = false;
      end();
    });
  };

  return {
    waiting,
    props: {
      onClick: onClick || busy ? press : undefined,
      ...(waiting && { "aria-busy": true, "aria-disabled": true, "data-press-busy": "" }),
    },
  };
}

/** Shows the value just picked while the promise that saves it is pending, then the saved one. */
export function usePickedValue<T>(value: T) {
  const reportFailure = useReportFailure();
  const [picked, setPicked] = useState<{ value: T } | null>(null);
  const latest = useRef(0);

  const track = (next: T, result: unknown) => {
    if (!(result instanceof Promise)) return;
    const id = ++latest.current;
    setPicked({ value: next });
    void result.catch(reportFailure).finally(() => {
      if (latest.current === id) setPicked(null);
    });
  };

  return { shown: picked ? picked.value : value, track };
}
