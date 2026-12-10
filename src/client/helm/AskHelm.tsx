import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { MessageSquarePlus, Paperclip } from "lucide-react";
import type { HelmCard } from "../../shared/helm-card";
import { Button, Details, StatusIcon } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { useToast } from "../useToast";
import { createHelmConversation, helmStateQueryKey, upsertOpen, type HelmState } from "./helm-api";

export function AskHelm({ card }: { card: HelmCard }) {
  const navigate = useNavigate();
  const cache = useQueryClient();
  const { showToast } = useToast();
  const [opening, setOpening] = useState(false);
  async function open() {
    setOpening(true);
    try {
      const conversation = await createHelmConversation({ card });
      if (!conversation.card) throw new Error("The card wasn't attached. Refresh Home and try again.");
      // A state read started before creation must not replace the new pane with the old set.
      await cache.cancelQueries({ queryKey: helmStateQueryKey });
      cache.setQueryData<HelmState>(helmStateQueryKey, (previous) => previous && upsertOpen(previous, conversation));
      void cache.invalidateQueries({ queryKey: helmStateQueryKey });
      navigate(`/helm?c=${encodeURIComponent(conversation.sessionId)}`);
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't open Helm", description: error instanceof Error ? error.message : String(error) });
    } finally {
      setOpening(false);
    }
  }
  return <Button variant="ghost" size="sm" disabled={opening} aria-busy={opening || undefined}
    aria-label={`Ask Helm about ${card.title}`} title="Open a new Helm chat with this card" onClick={() => void open()}>
    {opening ? <StatusIcon kind="working" decorative /> : <MessageSquarePlus size={14} aria-hidden="true" />}Ask Helm
  </Button>;
}

export function AttachedHelmCard({ card, fresh }: { card: HelmCard; fresh: boolean }) {
  const label = <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><Paperclip size={14} aria-hidden="true" />Attached card</span>;
  const sources = card.sources.map((source, index) => <p key={index} className={cx(DS.text.meta, "py-1")}>{source}</p>);
  const body = <div className="space-y-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
    <div className={cx(DS.text.sectionLabel, "flex flex-wrap items-center gap-x-3 gap-y-1")}>{fresh && label}{card.section}</div>
    <h3 className={DS.text.objectTitle}>{card.title}</h3>
    {card.details.map((text, index) => <p key={index} className={DS.text.prose}>{text}</p>)}
    {fresh ? <Details label="Sources" className="[&>summary]:min-h-10 md:[&>summary]:min-h-7">{sources}</Details> : sources}
  </div>;
  if (fresh) return <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
    <div className={cx(DS.layout.readingColumn, "my-auto py-4")}><div className={cx(DS.surface.group, "p-4")}>{body}</div></div>
  </div>;
  return <div className={cx(DS.layout.readingColumn, "max-h-[40%] overflow-y-auto")}>
    <Details label={label} detail={card.title} className="[&>summary]:min-h-10 md:[&>summary]:min-h-7">{body}</Details>
  </div>;
}
