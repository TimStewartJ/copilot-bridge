import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import { getSessionActivityTime, isSessionActive, lookupSession, type Session, type Task } from "../api";
import type { HelmConversation, HelmPanePreview, HelmState } from "./helm-api";
import type { PaneActivity } from "./helm-layout";

/** Any chat in Multiview. A Helm chat is one of them with a few details of its own. */
export type ChatPane = PaneActivity & {
  kind: "chat"; title: string; source: string; session: Session; preview?: HelmPanePreview; helm?: HelmConversation;
};

export type HelmPane = ChatPane | (PaneActivity & { kind: "missing"; title: string; retry?: () => void });

export function helmTitle(pane: HelmConversation): string {
  return pane.turnCount ? pane.title?.trim() || "Untitled conversation" : pane.card?.title ?? "New Helm";
}

/** Stands in until the chat lists name a new Helm chat. */
export function helmSession(conversation: HelmConversation, archived: boolean): Session {
  return {
    sessionId: conversation.sessionId, summary: helmTitle(conversation), archived, helm: true, linkedTaskIds: [],
    runState: conversation.replying ? "busy" : "idle", ...conversation.chat,
    needsUserInput: conversation.waiting, startTime: conversation.createdAt, modifiedTime: conversation.lastActiveAt,
    lastVisibleActivityAt: conversation.lastReplyAt ?? undefined,
    triggerSummary: { count: 0, runningCount: 0, nextRunAt: null },
  };
}

function helmPane(helm: HelmConversation, session: Session, source: string): ChatPane {
  const { sessionId, lastActiveAt, lastReplyAt, waiting, replying, triggerActive, preview } = helm;
  return {
    kind: "chat", helm, session, sessionId, title: helmTitle(helm), source, lastActiveAt, lastReplyAt,
    waiting, replying, triggerActive, stalled: session.runState === "stalled", ...(preview ? { preview } : {}),
  };
}

export function isPaneBusy(pane: ChatPane): boolean {
  return isSessionActive(pane.session) || pane.replying || !!pane.helm?.busy;
}

/** The server says whether a chat is unused: a zero turn count can still hold a summary. */
export function isPaneEmpty(pane: HelmPane | null | undefined): boolean {
  return pane?.kind === "chat" && !!pane.helm?.unused && !isPaneBusy(pane);
}

export function paneTitle(pane: HelmPane): string {
  return pane.title;
}

export function paneSource(pane: HelmPane): string {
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

/** `settled`: Helm's chats are known. Until then a pinned one would look unavailable. */
export function useHelmPanes(state: HelmState | undefined, settled: boolean, pins: ReadonlySet<string>, sessions: readonly Session[], tasks: readonly PaneTask[]) {
  const pinnedPreviews = state?.pinnedPreviews;
  const sourceOf = useMemo(() => {
    const names = new Map(tasks.map((task) => [task.id, task.title]));
    const links = new Map<string, string[]>();
    for (const task of tasks) {
      for (const id of task.activeSessionIds) links.set(id, [...links.get(id) ?? [], task.id]);
    }
    return (session: Session) => {
      const linked = new Set([...links.get(session.sessionId) ?? [], ...session.linkedTaskIds ?? []]);
      return [...linked].map((id) => names.get(id) ?? `Task ${id.slice(0, 8)}`).join(", ") || (session.helm ? "Helm" : "Quick Chat");
    };
  }, [tasks]);
  const chatPane = useMemo(() => {
    return (session: Session): HelmPane => {
      const sessionId = session.sessionId;
      const preview = pinnedPreviews?.[sessionId];
      return {
        kind: "chat", session, sessionId, source: sourceOf(session), title: session.summary || session.intentText || "Untitled chat",
        lastActiveAt: getSessionActivityTime(session) ?? "", lastReplyAt: session.lastVisibleActivityAt ?? null,
        waiting: session.needsUserInput, replying: session.runState === "busy", stalled: session.runState === "stalled",
        triggerActive: !!(session.triggerSummary?.nextRunAt || session.triggerSummary?.runningCount),
        ...(preview ? { preview } : {}),
      };
    };
  }, [sourceOf, pinnedPreviews]);

  const catalog = useMemo(() => {
    const byId = new Map<string, HelmPane>();
    const rows = new Map(sessions.map((session) => [session.sessionId, session]));
    const addHelm = (entry: HelmConversation, archived: boolean) => {
      const session = { ...helmSession(entry, archived), ...rows.get(entry.sessionId), archived };
      byId.set(entry.sessionId, helmPane(entry, session, sourceOf(session)));
    };
    for (const session of sessions) {
      if (pins.has(session.sessionId) && !session.isOptimistic && !session.archived) byId.set(session.sessionId, chatPane(session));
    }
    for (const entry of state?.recent ?? []) addHelm(entry, true);
    for (const entry of state?.open ?? []) addHelm(entry, false);
    return byId;
  }, [chatPane, sourceOf, pins, sessions, state]);

  const absent = settled ? [...pins].filter((id) => !catalog.has(id)) : [];
  const lookups = useQueries({ queries: absent.map(sessionLookup) });
  const resolved = absent.length ? new Map(catalog) : catalog;
  lookups.forEach((query, index) => {
    const sessionId = absent[index]!;
    const session = query.data?.[0];
    resolved.set(sessionId, session ? chatPane(session) : {
      kind: "missing", sessionId, replying: false, lastActiveAt: "", lastReplyAt: null,
      title: query.isFetching ? "Loading chat…" : query.isError ? "Couldn't load chat" : "Chat unavailable",
      retry: query.isFetching ? undefined : () => void query.refetch(),
    });
  });
  return useMemo(() => [...pins].flatMap((id) => resolved.get(id) ?? []), [pins, resolved]);
}
