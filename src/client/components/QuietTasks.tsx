import { Check, RotateCcw } from "lucide-react";
import { Button, Notice } from "../design/primitives";
import type { OutcomeReceipt } from "../hooks/useTaskOutcomes";

/** Confirms what an outcome did and offers to put it back exactly as it was. */
export function OutcomeNotice({ receipt, error, pending, onUndo, onDismiss }: {
  receipt: OutcomeReceipt | null; error: string; pending: boolean; onUndo: () => void; onDismiss: () => void;
}) {
  if (error) return <Notice tone="danger" title="The change was not saved" action={<Button size="sm" variant="ghost" onClick={onDismiss}>Dismiss</Button>}>{error}</Notice>;
  if (!receipt) return null;
  return <Notice tone="success" icon={<Check size={15} />} title={receipt.message}
    action={<div className="flex gap-1"><Button size="sm" disabled={pending} icon={<RotateCcw size={13} aria-hidden="true" />} onClick={onUndo}>Undo</Button>
      <Button size="sm" variant="ghost" disabled={pending} onClick={onDismiss}>Dismiss</Button></div>} />;
}
