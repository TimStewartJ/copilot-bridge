import { useCallback } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { API_BASE, type Session } from "../api";
import type { HelmCard } from "../../shared/helm-card";
import type { HelmPanePreview } from "../../shared/helm-preview";

export type { HelmPanePreview, HelmPreviewTone } from "../../shared/helm-preview";

export interface HelmConversation {
  sessionId: string;
  card?: HelmCard;
  title: string | null;
  createdAt: string;
  lastActiveAt: string;
  turnCount: number;
  /** Nobody has written here and it holds nothing, so it can be deleted without asking. */
  unused?: true;
  busy: boolean;
  triggerActive?: boolean;
  replying: boolean;
  /** Visible activity time of Helm's latest finished reply; null before any reply. */
  lastReplyAt: string | null;
  /** Not archived. */
  open?: boolean;
  /** Stopped to ask the user something. */
  waiting?: boolean;
  /** Compact Multi-view preview, computed on the server. */
  preview?: HelmPanePreview;
  /** What a chat list row says about any chat, for one that is open or pinned. */
  chat?: Pick<Session, "runState" | "backgroundAgents" | "hasPlan" | "eventLogSizeBytes" | "linkedTaskIds">;
}

export interface HelmState {
  /** The phone app's single conversation; the web shows `open`. */
  current: HelmConversation | null;
  /** Conversations that are not archived, oldest first. A pin puts one in Multiview. */
  open: HelmConversation[];
  /** Completed replies, not the pinned chats' mid-turn activity. */
  pinnedReplyAt?: Record<string, string>;
  /** Compact Multi-view previews for non-Helm pinned chats. */
  pinnedPreviews?: Record<string, HelmPanePreview>;
  /** When each hidden Multiview chat returns; a past time means back but not opened yet. */
  hidden?: Record<string, string>;
  /** The user's arrangement, shared by every device; may name chats no longer in Multiview. */
  order?: string[];
  /** Offered when Helm opened fresh: the most recent conversation with history. */
  resumable: HelmConversation | null;
  recent: HelmConversation[];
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

export const putHelmHidden = (sessionId: string, until: string | null) =>
  helmRequest<Record<string, string>>(`/hidden/${encodeURIComponent(sessionId)}`, { method: "PUT", body: JSON.stringify({ until }) });

export const markReturnedHelmOpened = (sessionId: string, until: string) =>
  helmRequest<Record<string, string>>(`/hidden/${encodeURIComponent(sessionId)}/opened`, { method: "POST", body: JSON.stringify({ until }) });

export const swapHelmOrder = (a: string, b: string) =>
  helmRequest<string[]>("/order/swap", { method: "POST", body: JSON.stringify({ a, b }) });
export const clearHelmOrder = () => helmRequest<string[]>("/order", { method: "DELETE" });

export const fetchHelmState = (signal?: AbortSignal) => helmRequest<HelmState>("", { signal });
export const createHelmConversation = (options: { model?: string; card?: HelmCard } = {}) =>
  helmRequest<HelmConversation>("/conversations", { method: "POST", body: JSON.stringify(options) });
export const startFreshHelm = () => helmRequest<HelmState>("/fresh", { method: "POST" });
/** Archived chats that were in Multiview, newest first. */
export const fetchMultiviewHistory = async (signal: AbortSignal) =>
  (await helmRequest<{ sessions: Session[] }>("/history", { signal })).sessions;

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

/** Cancels an unpopulated initial fetch so a mid-flight backfill announcement is never dropped. */
export async function refreshHelmState(client: QueryClient) {
  const filter = { queryKey: helmStateQueryKey };
  if (!client.getQueryData(helmStateQueryKey)) await client.cancelQueries(filter);
  await client.invalidateQueries(filter);
}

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
