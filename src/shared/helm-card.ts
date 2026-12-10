import { isRecord } from "./is-record.js";

/** An inert snapshot, never an action payload or a link to a mutable row in the latest brief. */
export interface HelmCard {
  section: string;
  title: string;
  details: string[];
  sources: string[];
}

function lines(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 64 && value.every((line) => typeof line === "string");
}

export function parseHelmCard(value: unknown): HelmCard | undefined {
  if (!isRecord(value)) return undefined;
  const { section, title, details, sources } = value;
  if (typeof section !== "string" || !section.trim() || section.length > 80 || typeof title !== "string" || !title.trim()
    || !lines(details) || !lines(sources)) return undefined;
  const card = { section, title, details, sources };
  return JSON.stringify(card).length <= 32_000 ? card : undefined;
}
