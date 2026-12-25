// Chats taken out of Multiview until a time: what is out now, what just came back, and the choices.
import { useEffect, useMemo, useRef, useState } from "react";
import { useHelmStateQuery } from "./helm-api";

export interface HelmHidden {
  /** Return times of the chats out of sight now, soonest first. */
  hidden: ReadonlyMap<string, string>;
  /** Back in Multiview, and not opened since. */
  returned: ReadonlyMap<string, string>;
}

export function splitHidden(until: Readonly<Record<string, string>> | undefined, now: number): HelmHidden {
  const rows = Object.entries(until ?? {}).sort(([, a], [, b]) => Date.parse(a) - Date.parse(b));
  return {
    hidden: new Map(rows.filter(([, at]) => Date.parse(at) > now)),
    returned: new Map(rows.filter(([, at]) => Date.parse(at) <= now)),
  };
}

const CHECK_MS = 15_000;

/** `canReturn` holds a due chat back while its arrival would replace something in progress. */
export function useHelmHidden(canReturn?: () => boolean): HelmHidden {
  const until = useHelmStateQuery().data?.hidden;
  const [now, setNow] = useState(Date.now);
  const value = useMemo(() => splitHidden(until, now), [until, now]);
  const hold = useRef(canReturn);
  hold.current = canReturn;
  const next = [...value.hidden.values()][0];
  useEffect(() => {
    if (!next) return;
    // An interval, not one long timer: a laptop that slept catches up on waking.
    const check = () => {
      if (Date.now() >= Date.parse(next) && hold.current?.() !== false) setNow(Date.now());
    };
    check();
    const timer = setInterval(check, CHECK_MS);
    return () => clearInterval(timer);
  }, [next]);
  return value;
}

export interface HideChoice {
  label: string;
  at: Date;
}

/** The first choice is the default. */
export function hideChoices(now = new Date()): HideChoice[] {
  const inDays = (days: number, hour?: number) => {
    const at = new Date(now);
    at.setDate(at.getDate() + days);
    if (hour !== undefined) at.setHours(hour, 0, 0, 0);
    return at;
  };
  return [
    { label: "1 day", at: inDays(1) },
    { label: "3 hours", at: new Date(now.getTime() + 3 * 3_600_000) },
    { label: "Tomorrow morning", at: inDays(1, 9) },
    { label: "3 days", at: inDays(3) },
    { label: "1 week", at: inDays(7) },
  ];
}

/** "Fri 9:00 AM" inside a week, where a weekday is unambiguous; "Jan 4, 9:00 AM" after that. */
export function formatReturn(at: string | Date, now = new Date()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const weekOut = new Date(now);
  weekOut.setDate(weekOut.getDate() + 6);
  weekOut.setHours(23, 59, 59, 999);
  if (date <= weekOut) return `${date.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  const year = date.getFullYear() === now.getFullYear() ? undefined : "numeric";
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric", year })}, ${time}`;
}

/** Keeps hidden chats at their old places in a saved order, so they return where they were. */
export function keepHiddenPlaces(next: readonly string[], sequence: readonly string[], hidden: ReadonlyMap<string, string>): string[] {
  const result = [...next];
  sequence.forEach((id, index) => {
    if (hidden.has(id) && !result.includes(id)) result.splice(index, 0, id);
  });
  return result;
}
