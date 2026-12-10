import { formatBridgeLink } from "../../shared/bridge-links";
import type { HelmCard } from "../../shared/helm-card";
import type {
  HelmAction, HelmBriefItem, HelmHandledView, HelmItemState, HelmMemoryChange, HelmMemoryEntry,
  HelmOnYou, HelmProposal, HelmRunView, HelmTarget, HelmWatching,
} from "../../shared/helm-thinker";
import type { HomeReviewFinding } from "../../shared/home";

export const KIND_LABEL: Record<HelmBriefItem["kind"], string> = { question: "Question", decision: "Decision", due: "Due", connects: "Connects tasks", fyi: "Worth knowing" };

type Line = string | null | undefined;
const lines = (...values: Line[]) => values.filter((value): value is string => !!value);
const join = (...values: Line[]) => lines(...values).join(" · ");

function target({ bridge, taskId, sessionId }: HelmTarget, url?: string): string {
  if (bridge !== "local") return join(bridge, taskId && `Task ${taskId}`, sessionId && `Chat ${sessionId}`, url);
  return join(taskId && formatBridgeLink({ kind: "task", taskId }), sessionId && formatBridgeLink({ kind: "session", sessionId }), url);
}

/** Keep the visible choices and their references, not executable actions or outbound drafts. */
function actionSource(action: HelmAction): string {
  const dest = action.do;
  const ref = dest.type === "close_tasks" ? dest.taskIds.map((taskId) => target({ bridge: dest.bridge, taskId })).join(", ")
    : dest.type === "tick" ? `${dest.bridge} checklist ${dest.actionId}` : target(dest, action.url);
  return join(`Option: ${action.label}`, ref, dest.type === "answer" ? dest.requestId : undefined);
}

function briefSource(run: HelmRunView, id?: string): string {
  return join(`Brief ${run.id}`, run.startedAt, id, run.transcriptAvailable ? target({ bridge: "local", sessionId: run.sessionId }) : undefined);
}

export function itemCard(run: HelmRunView, item: HelmBriefItem, bridgeLabel: string, state?: HelmItemState): HelmCard {
  return {
    section: join("Needs you", KIND_LABEL[item.kind]), title: item.title,
    details: lines(`Helm: ${item.recommendation}`, item.why, state && join(state.status, state.outcome)),
    sources: lines(join(bridgeLabel, item.bridge, item.source),
      ...item.evidence.map((e) => join(e.label, e.target ? target(e.target, e.url) : e.url)),
      item.url && !item.evidence.some((e) => e.url === item.url) ? item.url : undefined,
      item.reply && join("Reply to", target(item.reply), item.reply.requestId),
      ...item.actions.map(actionSource), briefSource(run, item.id)),
  };
}

export function reviewCard(item: HomeReviewFinding): HelmCard {
  return {
    section: "Review finding", title: item.reviewDecision, details: [item.claim],
    sources: lines(item.ref, join(item.taskTitle, item.title, target({ bridge: "local", taskId: item.taskId, sessionId: item.sessionId })),
      `Report ${item.reportId} · Evidence ${item.evidenceIndex} · ${item.createdAt}`),
  };
}

export function onYouCard(run: HelmRunView, entry: HelmOnYou, bridgeLabel?: string): HelmCard {
  return { section: "On you", title: entry.title, details: lines(entry.nextAction, ...entry.reasons),
    sources: [join(bridgeLabel, target(entry, entry.url)), briefSource(run)] };
}

export function memoryCard(entry: HelmMemoryEntry, names: Record<string, string>): HelmCard {
  return { section: "Helm suggests remembering", title: entry.text, details: [entry.kind],
    sources: lines(entry.source, ...entry.fromSources.map((id) => join(names[id], id)), join(`Memory ${entry.id}`, entry.key)) };
}

export function handledCard(run: HelmRunView, entry: HelmHandledView, bridgeLabel?: string): HelmCard {
  return { section: "Handled", title: `Marked read: ${entry.title}`, details: lines(entry.why, entry.at, entry.undoneAt && `Undone: ${entry.undoneAt}`),
    sources: [join(bridgeLabel, target(entry, entry.url)), briefSource(run, entry.id)] };
}

export function proposalCard(run: HelmRunView, proposal: HelmProposal): HelmCard {
  return { section: "Helm proposes", title: proposal.text, details: [],
    sources: [...proposal.actions.map(actionSource), briefSource(run, proposal.id)] };
}

export function watchingCard(run: HelmRunView, watch: HelmWatching, bridgeLabel?: string): HelmCard {
  return { section: "Watching", title: watch.text, details: [],
    sources: lines(join(bridgeLabel ?? watch.bridge, target(watch, watch.url)), briefSource(run)) };
}

export function learnedCard(run: HelmRunView, change: HelmMemoryChange): HelmCard {
  return { section: "What Helm learned", title: change.text, details: [join(change.kind, change.op)], sources: [briefSource(run)] };
}
