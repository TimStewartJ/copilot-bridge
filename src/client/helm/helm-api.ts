import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { API_BASE } from "../api";
import type { HelmCard } from "../../shared/helm-card";

export interface HelmConversation {
  sessionId: string;
  card?: HelmCard;
  title: string | null;
  createdAt: string;
  lastActiveAt: string;
  turnCount: number;
  kept: boolean;
  busy: boolean;
  triggerActive?: boolean;
  replying: boolean;
  handsFree: boolean;
  /** Visible activity time of Helm's latest finished reply; null before any reply. */
  lastReplyAt: string | null;
  /** Shown side by side in Helm. */
  open?: boolean;
  /** Stopped to ask the user something. */
  waiting?: boolean;
  /** The start of Helm's latest reply, when the server has it. */
  preview?: string;
  /** Idle archive deadline; absent while kept or protected by trigger work. */
  expiresAt?: string;
}

export interface HelmState {
  settingsSchemaVersion?: 1;
  /** The phone app's single conversation; the web shows `open`. */
  current: HelmConversation | null;
  /** Conversations open side by side, oldest first. */
  open: HelmConversation[];
  /** Offered when Helm opened fresh: the most recent conversation with history. */
  resumable: HelmConversation | null;
  recent: HelmConversation[];
  policy: { freshAfterMs: number; retainMs: number; maxConversations: number; maxOpen?: number };
}

async function helmRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}/api/helm${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => undefined) as { error?: string } | undefined;
    throw new Error(body?.error ?? res.statusText ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const fetchHelmPins = (signal: AbortSignal) => helmRequest<string[]>("/pins", { signal });
export const putHelmPin = (sessionId: string, pinned: boolean) =>
  helmRequest<{ ok: true }>(`/pins/${encodeURIComponent(sessionId)}`, { method: "PUT", body: JSON.stringify({ pinned }) });
export const importHelmPins = (sessionIds: string[]) =>
  helmRequest<{ ok: true }>("/pins/import", { method: "POST", body: JSON.stringify({ sessionIds }) });

export const fetchHelmState = (signal?: AbortSignal) => helmRequest<HelmState>("", { signal });
export const createHelmConversation = (options: { model?: string; card?: HelmCard } = {}) =>
  helmRequest<HelmConversation>("/conversations", { method: "POST", body: JSON.stringify(options) });
export const closeHelmConversation = (sessionId: string) =>
  helmRequest<HelmState>(`/conversations/${encodeURIComponent(sessionId)}/close`, { method: "POST" });
export const startFreshHelm = () => helmRequest<HelmState>("/fresh", { method: "POST" });
export const resumeHelmConversation = (sessionId: string) =>
  helmRequest<HelmConversation>(`/conversations/${encodeURIComponent(sessionId)}/resume`, { method: "POST" });
export const setHelmConversationKept = (sessionId: string, kept: boolean) =>
  helmRequest<HelmConversation>(`/conversations/${encodeURIComponent(sessionId)}`, { method: "PATCH", body: JSON.stringify({ kept }) });
export const deleteHelmConversation = (sessionId: string) =>
  helmRequest<{ ok: true }>(`/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" });

export function upsertOpen(previous: HelmState, conversation: HelmConversation): HelmState {
  const open = previous.open.some((entry) => entry.sessionId === conversation.sessionId)
    ? previous.open.map((entry) => (entry.sessionId === conversation.sessionId ? conversation : entry))
    : [...previous.open, conversation];
  return {
    ...previous,
    current: conversation,
    open,
    resumable: null,
    recent: previous.recent.filter((entry) => entry.sessionId !== conversation.sessionId),
  };
}

export const helmStateQueryKey = ["helm", "state"] as const;

export function useHelmStateQuery() {
  return useQuery({
    queryKey: helmStateQueryKey,
    queryFn: ({ signal }) => fetchHelmState(signal),
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  });
}

export function useInvalidateHelmState() {
  const queryClient = useQueryClient();
  return useCallback(() => queryClient.invalidateQueries({ queryKey: helmStateQueryKey }), [queryClient]);
}

/** Time left in Helm before an idle chat moves to Archived. */
export function describeHelmExpiry(conversation: Pick<HelmConversation, "kept" | "expiresAt">, now = Date.now()): string {
  if (conversation.kept) return "Kept";
  if (!conversation.expiresAt) return "";
  const remaining = Date.parse(conversation.expiresAt) - now;
  if (!Number.isFinite(remaining)) return "";
  const days = Math.floor(remaining / 86_400_000);
  if (days >= 1) return `Archives in ${days}d`;
  const hours = Math.floor(remaining / 3_600_000);
  return hours >= 1 ? `Archives in ${hours}h` : "Archives soon";
}

export function describeDuration(ms: number): string {
  const hours = Math.round(ms / 3_600_000);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(ms / 86_400_000);
  return `${days} days`;
}
