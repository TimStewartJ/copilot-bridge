import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, History, Loader2 } from "lucide-react";
import type { Session, TriggerDeliveryView, TriggerView } from "../api";
import Dialog from "../design/Dialog";
import { Button, DisclosureRow, EmptyHint, Notice, StatusIcon } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { useSessionTriggersQuery, useTriggerActionMutation, useTriggerDeliveryQuery, type TriggerAction } from "../hooks/queries/useTriggers";
import { isTriggerLive, triggerLabel, triggerStatusLabel } from "../lib/trigger-presentation";
import { timeAgo } from "../time";
import { TriggerEditor } from "./TriggerDetailSheet";
import TriggerDetail from "./triggers/TriggerDetail";
import { TriggerRow } from "./triggers/TriggerParts";

interface TriggerSheetProps {
  session: Pick<Session, "sessionId" | "summary">;
  onClose: () => void;
  restoreFocusTo?: HTMLElement | null;
  manageAll?: boolean;
}

/** Don't query a chat's history until asked, or clip the sheet inside the details scroller. */
export function TriggerHistoryButton({ sessionId }: { sessionId: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" variant="ghost" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <History size={14} aria-hidden="true" />Trigger history
    </Button>
    {open && createPortal(<TriggerSheet session={{ sessionId }} onClose={() => setOpen(false)} />, document.body)}
  </>;
}

/** A chat's triggers, with details and actions under each row. */
export default function TriggerSheet({ session, onClose, restoreFocusTo, manageAll = false }: TriggerSheetProps) {
  const query = useSessionTriggersQuery(session.sessionId);
  const actionMutation = useTriggerActionMutation();
  const [openId, setOpenId] = useState<string | null>(null);
  // Diff against the record the user opened, even if a run refreshes the list during editing.
  const [editing, setEditing] = useState<TriggerView | null>(null);
  const restoreRef = useRef(restoreFocusTo);
  const triggers = query.data?.triggers ?? [];
  const live = triggers.filter((trigger) => isTriggerLive(trigger.status));
  const stopped = triggers.filter((trigger) => !isTriggerLive(trigger.status));
  const labels = new Map(triggers.map((trigger) => [trigger.id, triggerLabel(trigger)]));
  const deliveries = (query.data?.recentDeliveries ?? []).filter((item) =>
    !manageAll || labels.has(item.triggerId) || item.status === "cancelled");
  // A single live trigger leaves nothing to choose between, so it opens straight away.
  const shownId = openId ?? (live.length === 1 && stopped.length === 0 ? live[0]!.id : null);

  useEffect(() => () => {
    if (restoreRef.current?.isConnected) restoreRef.current.focus();
  }, []);

  if (editing && labels.has(editing.id)) {
    return (
      <TriggerEditor key={editing.id} trigger={editing} onClose={() => setEditing(null)} onSaved={() => {
        setEditing(null);
        void query.refetch();
      }} />
    );
  }

  const act = async (action: TriggerAction, id: string) => {
    await actionMutation.mutateAsync({ action, id });
  };

  const renderRows = (items: TriggerView[]) => (
    <div className={DS.surface.divided}>
      {items.map((trigger) => {
        const expanded = shownId === trigger.id;
        return (
          <div key={trigger.id} className="py-1">
            <TriggerRow trigger={trigger} expanded={expanded} onOpen={() => setOpenId(expanded ? "" : trigger.id)} />
            {expanded && (
              <div className={cx(DS.motion.reveal, "pb-4 pl-1 pt-3")}>
                <TriggerDetail inline trigger={trigger} onAction={act} onDeleted={() => setOpenId(null)}
                  onEdit={manageAll && trigger.status !== "running" ? () => setEditing(trigger) : undefined} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  return (
    <Dialog title="Triggers" description={session.summary || session.sessionId.slice(0, 8)} closeLabel="Close triggers" pending={false} onClose={onClose}>
      <div className="space-y-4">
        {query.error && (
          <Notice tone="danger" icon={<AlertTriangle size={14} />} title="Could not refresh triggers"
            action={<Button size="sm" onClick={() => void query.refetch()}>Retry</Button>}>
            {query.error instanceof Error ? query.error.message : "Failed to load triggers."}
          </Notice>
        )}

        {query.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-text-muted">
            <Loader2 size={16} className="animate-spin" />
            Loading triggers
          </div>
        ) : triggers.length === 0 && deliveries.length === 0 ? (
          !query.error && <EmptyHint>No triggers.</EmptyHint>
        ) : (
          <>
            {manageAll ? renderRows(triggers) : live.length > 0 ? renderRows(live) : <EmptyHint>No active triggers.</EmptyHint>}
            <div className="space-y-0.5">
              {!manageAll && stopped.length > 0 && (
                <DisclosureRow label="Stopped" meta={stopped.length}>
                  {renderRows(stopped)}
                </DisclosureRow>
              )}
              {deliveries.length > 0 && <DeliveriesRow sessionId={session.sessionId} deliveries={deliveries} labels={labels} />}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

function SavedResult({ sessionId, id }: { sessionId: string; id: string }) {
  const query = useTriggerDeliveryQuery(sessionId, id);
  if (query.error) return <Notice tone="danger">{query.error.message}</Notice>;
  if (!query.data) return <EmptyHint>Loading result</EmptyHint>;
  return <div className="whitespace-pre-wrap break-words text-[13px] text-text-primary">{query.data.text}</div>;
}

function DeliveriesRow({ sessionId, deliveries, labels }: { sessionId: string; deliveries: TriggerDeliveryView[]; labels: Map<string, string> }) {
  const failed = deliveries.filter((delivery) => delivery.status === "failed").length;
  const cancelled = deliveries.filter((delivery) => delivery.status === "cancelled").length;
  return (
    <DisclosureRow
      label="Deliveries"
      detail={failed > 0 ? <span className="text-error">{failed} failed</span> : cancelled > 0 ? `${cancelled} cancelled` : undefined}
      meta={deliveries.length}
    >
      <div className={DS.surface.divided}>
        {deliveries.map((delivery) => delivery.status === "cancelled" ? (
          <DisclosureRow
            key={delivery.id}
            icon={<StatusIcon kind="closed" decorative />}
            label={<>
              <span className="block truncate text-text-primary">{labels.get(delivery.triggerId) ?? "Removed trigger"}</span>
              <span className="block whitespace-normal text-xs">
                {delivery.unconfirmed ? "Delivery unconfirmed" : "Not delivered"}: chat {delivery.retirementReason}
              </span>
            </>}
            meta={timeAgo(delivery.updatedAt)}
            title={new Date(delivery.updatedAt).toLocaleString()}
          >
            <SavedResult sessionId={sessionId} id={delivery.id} />
          </DisclosureRow>
        ) : (
          <div key={delivery.id} className="flex items-start gap-2.5 py-2">
            <StatusIcon
              kind={delivery.status === "failed" ? "danger" : delivery.status === "completed" ? "done" : "working"}
              label={triggerStatusLabel(delivery.status)}
            />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-baseline justify-between gap-2">
                <span className="truncate text-[13px] text-text-primary">
                  {labels.get(delivery.triggerId) ?? "Removed trigger"} · {triggerStatusLabel(delivery.status)}
                </span>
                <span className={cx(DS.text.meta, "shrink-0")} title={new Date(delivery.updatedAt).toLocaleString()}>
                  {timeAgo(delivery.updatedAt)}
                </span>
              </div>
              {delivery.error && <p className="mt-1 break-words text-xs text-error">{delivery.error}</p>}
            </div>
          </div>
        ))}
      </div>
    </DisclosureRow>
  );
}
