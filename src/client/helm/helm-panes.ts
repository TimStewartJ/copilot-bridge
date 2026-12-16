import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import { getSessionActivityTime, lookupSession, type Session, type Task } from "../api";
import type { HelmConversation, HelmPanePreview, HelmState } from "./helm-api";
import type { PaneActivity } from "./helm-layout";
import { helmPaneIds } from "./helm-pins";

export type HelmPane =
  | (HelmConversation & { kind: "helm"; open: boolean })
  | (PaneActivity & { kind: "chat"; title: string; source: string; session: Session; preview?: HelmPanePreview })
  | (PaneActivity & { kind: "missing"; title: string; retry?: () => void });

export function helmTitle(pane: HelmConversation): string {
  return pane.turnCount ? pane.title?.trim() || "Untitled conversation" : pane.card?.title ?? "New Helm";
}

export function paneTitle(pane: HelmPane): string {
  return pane.kind === "helm" ? helmTitle(pane) : pane.title;
}

export function paneSource(pane: HelmPane): string {
  if (pane.kind === "helm") return pane.open ? "Open Helm" : "Archived Helm";
  if (pane.kind === "missing") return pane.sessionId.slice(0, 8);
  return pane.session.archived ? `Archived · ${pane.source}` : pane.source;
}

function sessionLookup(id: string) {
  return {
    queryKey: ["sessions", "lookup", id],
    queryFn: ({ signal }: { signal: AbortSignal }) => lookupSession(id, signal),
  };
}

export type PaneTask = Pick<Task, "id" | "title" | "activeSessionIds">;

export function useHelmPanes(state: HelmState | undefined, pins: ReadonlySet<string>, sessions: readonly Session[], tasks: readonly PaneTask[], listeningId: string | null) {
  const pinnedPreviews = state?.pinnedPreviews;
  const chatPane = useMemo(() => {
    const names = new Map(tasks.map((task) => [task.id, task.title]));
    const links = new Map<string, string[]>();
    for (const task of tasks) {
      for (const id of task.activeSessionIds) links.set(id, [...links.get(id) ?? [], task.id]);
    }
    return (session: Session): HelmPane => {
      const sessionId = session.sessionId;
      const linked = new Set([...links.get(sessionId) ?? [], ...session.linkedTaskIds ?? []]);
      const source = [...linked].map((id) => names.get(id) ?? `Task ${id.slice(0, 8)}`).join(", ") || "Quick Chat";
      const preview = pinnedPreviews?.[sessionId];
      return {
        kind: "chat", session, sessionId, source, title: session.summary || session.intentText || "Untitled chat",
        lastActiveAt: getSessionActivityTime(session) ?? "", lastReplyAt: session.lastVisibleActivityAt ?? null,
        waiting: session.needsUserInput, replying: session.runState === "busy", stalled: session.runState === "stalled",
        triggerActive: !!(session.triggerSummary?.nextRunAt || session.triggerSummary?.runningCount),
        handsFree: sessionId === listeningId,
        ...(preview ? { preview } : {}),
      };
    };
  }, [tasks, listeningId, pinnedPreviews]);

  const catalog = useMemo(() => {
    const byId = new Map<string, HelmPane>();
    for (const session of sessions) {
      if (pins.has(session.sessionId) && !session.isOptimistic && !session.archived) byId.set(session.sessionId, chatPane(session));
    }
    for (const entry of state?.recent ?? []) byId.set(entry.sessionId, { ...entry, kind: "helm", open: false });
    for (const entry of state?.open ?? []) byId.set(entry.sessionId, { ...entry, kind: "helm", open: true });
    return byId;
  }, [chatPane, pins, sessions, state]);

  const absent = [...pins].filter((id) => !catalog.has(id));
  const lookups = useQueries({ queries: absent.map(sessionLookup) });
  const resolved = absent.length ? new Map(catalog) : catalog;
  lookups.forEach((query, index) => {
    const sessionId = absent[index]!;
    const session = query.data?.[0];
    resolved.set(sessionId, session ? chatPane(session) : {
      kind: "missing", sessionId, replying: false, handsFree: false, lastActiveAt: "", lastReplyAt: null,
      title: query.isFetching ? "Loading chat…" : query.isError ? "Couldn't load chat" : "Chat unavailable",
      retry: query.isFetching ? undefined : () => void query.refetch(),
    });
  });
  return useMemo(() => [...helmPaneIds(state?.open, pins)].map((id) => resolved.get(id)!), [state?.open, pins, resolved]);
}
