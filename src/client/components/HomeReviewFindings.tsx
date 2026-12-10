import type { HomeReviewFinding } from "../../shared/home";
import { Badge, Button, Notice } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { useAcknowledgeReviewFinding, type useReviewFindingsQuery } from "../hooks/queries/useUnattendedRuns";
import { AskHelm } from "../helm/AskHelm";
import { reviewCard } from "../helm/helm-cards";
import { timeAgo } from "../time";
import { EvidenceRef } from "./VerificationCard";

type OpenChat = (id: string, taskId?: string) => void;

function FindingRow({ item, onSelectSession, askHelm }: { item: HomeReviewFinding; onSelectSession: OpenChat; askHelm: boolean }) {
  const acknowledge = useAcknowledgeReviewFinding();
  return <article className="min-w-0 border-t border-border py-4 first:border-t-0 first:pt-1">
    <div className={cx(DS.text.meta, "flex items-center gap-2")}>
      <Badge tone="warning">Review finding</Badge>
      <span className="min-w-0 truncate">{item.taskTitle ?? item.title}</span>
      <span className="shrink-0">{timeAgo(item.createdAt)}</span>
    </div>
    <h3 className={cx(DS.text.objectTitle, "mt-2 break-words")}>{item.reviewDecision}</h3>
    <p className={cx(DS.text.content, "my-1 break-words")}>{item.claim}</p>
    <EvidenceRef value={item.ref} />
    <div className="mt-3 flex flex-wrap gap-2">
      <Button size="sm" onClick={() => onSelectSession(item.sessionId, item.taskId)}>Inspect run</Button>
      {askHelm && <AskHelm card={reviewCard(item)} />}
      <Button size="sm" variant="ghost" disabled={acknowledge.isPending} onClick={() => acknowledge.mutate(item)}>Mark handled</Button>
    </div>
    {acknowledge.error && <p role="alert" className={cx(DS.tone.danger, "mt-2 text-xs")}>{acknowledge.error.message}</p>}
  </article>;
}

export default function HomeReviewFindings({ query, onSelectSession, askHelm = false }: {
  query: ReturnType<typeof useReviewFindingsQuery>; onSelectSession: OpenChat; askHelm?: boolean;
}) {
  return <>
    {query.isError && <Notice tone="warning" title="Review findings unavailable">
      {query.data ? "Showing saved findings. " : ""}<Button size="sm" variant="ghost" onClick={() => void query.refetch()}>Retry</Button>
    </Notice>}
    {query.data?.map(item => <FindingRow key={`${item.reportId}/${item.evidenceIndex}`} item={item} onSelectSession={onSelectSession} askHelm={askHelm} />)}
  </>;
}
