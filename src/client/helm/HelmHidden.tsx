// Hide a chat until later, and the list of chats that are out of Multiview for now.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { AlarmClock, Eye } from "lucide-react";
import ContextMenu, { type ContextMenuPosition } from "../components/ContextMenu";
import Sheet from "../design/Sheet";
import { Button, IconButton, IdentitySwatch, StatusIcon, TextInput } from "../design/primitives";
import type { IdentityColor } from "../design/identity";
import { DS, cx } from "../design/tokens";
import { toDateTimeInputValue } from "../lib/task-revisit";
import { formatReturn, hideChoices } from "./helm-hidden";
import type { HelmPaneStatus } from "./helm-layout";
import { paneTitle, type HelmPane } from "./helm-panes";

/** Opens the times for one chat; a chat that is hidden now says until when. */
export function HideButton({ pane, until, expanded, className, onOpen }: {
  pane: HelmPane;
  until?: string;
  expanded: boolean;
  className?: string;
  onOpen(position: ContextMenuPosition): void;
}) {
  // The menu closes on mousedown, so the click that follows must not open it again.
  const wasOpen = useRef(false);
  const props = {
    "aria-haspopup": "dialog", "aria-expanded": expanded, className,
    onPointerDown: () => { wasOpen.current = expanded; },
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      const reopen = wasOpen.current;
      wasOpen.current = false;
      if (reopen) return;
      const box = event.currentTarget.getBoundingClientRect();
      onOpen({ x: box.left, y: box.bottom + 4 });
    },
  } as const;
  const icon = <AlarmClock size={14} aria-hidden="true" />;
  if (until) return <Button size="sm" icon={icon} title="Change time" {...props}>Hidden until {formatReturn(until)}</Button>;
  return <IconButton label={`Hide ${paneTitle(pane)} until…`} title="Hide until…" {...props}>{icon}</IconButton>;
}

/** Arrows walk the rows, and Tab stays inside instead of reaching the page beneath. */
function stepFocus(event: KeyboardEvent<HTMLElement>) {
  const tab = event.key === "Tab";
  if (!tab && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  // A date field uses both itself, moving between its parts.
  if (event.target instanceof HTMLInputElement) return;
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input"));
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const back = tab ? event.shiftKey : event.key === "ArrowUp";
  event.preventDefault();
  rows[(at + (back ? -1 : 1) + rows.length) % rows.length]?.focus();
}

/** Null for a time that has passed, or one the clocks skip that night. */
function readCustomTime(value: string | null): Date | null {
  const at = new Date(value ?? "");
  return at.getTime() > Date.now() && toDateTimeInputValue(at.toISOString()) === value ? at : null;
}

/** Times to hide a chat until: a popover at its button, or a sheet on a phone. */
export function HideMenu({ pane, until, position, onChoose, onShow, onClose }: {
  pane: HelmPane;
  until?: string;
  /** Absent on a phone, which gets the sheet. */
  position?: ContextMenuPosition;
  onChoose(at: Date): void;
  onShow(): void;
  onClose(): void;
}) {
  const [choices] = useState(() => hideChoices());
  const [custom, setCustom] = useState<string | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // The popover is invisible until it has been measured, and cannot take focus before that.
    const frame = window.requestAnimationFrame(() => first.current?.focus());
    return () => {
      window.cancelAnimationFrame(frame);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  const rows = <>
    {until && <>
      <button type="button" className={DS.menu.item} onClick={onShow}><Eye size={14} aria-hidden="true" />Show now</button>
      <div className={DS.menu.divider} />
    </>}
    {choices.map((choice, index) => (
      <button key={choice.label} ref={index === 0 ? first : undefined} type="button"
        className={cx(DS.menu.item, index === 0 && cx(DS.menu.selected, "font-medium"))} onClick={() => onChoose(choice.at)}>
        <span className="flex-1">{choice.label}</span>
        <span className={DS.text.meta}>{formatReturn(choice.at)}</span>
      </button>
    ))}
    <div className={DS.menu.divider} />
    {custom === null ? (
      <button type="button" className={DS.menu.item} onClick={() => setCustom(toDateTimeInputValue(choices[0]!.at.toISOString()))}>
        Pick a time…
      </button>
    ) : (
      <form className="flex items-center gap-2 px-3 py-1.5" onSubmit={event => { 
        event.preventDefault();
        const at = readCustomTime(custom);
        if (at) onChoose(at);
      }}>
        <TextInput type="datetime-local" aria-label="Hide until" autoFocus value={custom} min={toDateTimeInputValue(new Date().toISOString())}
          className="min-w-0 flex-1" onChange={event => setCustom(event.target.value)} />
        <Button type="submit" disabled={!readCustomTime(custom)}>Hide</Button>
      </form>
    )}
  </>;

  if (!position) return <Sheet title="Hide until" detail={paneTitle(pane)} onClose={onClose} bodyClassName="px-2 pt-2">{rows}</Sheet>;
  return <ContextMenu position={position} onClose={onClose}>
    <div role="dialog" aria-labelledby={titleId} onKeyDown={stepFocus} className="w-72 max-w-full px-1">
      <div id={titleId} className="flex min-w-0 items-baseline gap-2 px-3 pb-1.5 pt-1">
        <span className={cx(DS.text.sectionTitle, "shrink-0")}>Hide until</span>
        <span className={cx(DS.text.meta, "truncate")}>{paneTitle(pane)}</span>
      </div>
      {rows}
    </div>
  </ContextMenu>;
}

/** How many chats are hidden, marked when one of them needs a look; nothing when none are. */
export function HiddenButton({ count, status, className, onClick }: {
  count: number;
  status: HelmPaneStatus | null;
  className: string;
  onClick(): void;
}) {
  if (!count) return null;
  const label = `${count} hidden ${count === 1 ? "chat" : "chats"}`;
  const note = status === "waiting" ? ", one needs you" : status === "unread" ? ", new reply" : "";
  return <button type="button" className={className} aria-haspopup="dialog" aria-label={label + note} title={label + note} onClick={onClick}>
    <span className="relative flex">
      <AlarmClock size={16} aria-hidden="true" />
      {(status === "waiting" || status === "unread") && <span className={DS.status.corner}>
        <StatusIcon kind={status === "waiting" ? "needs-input" : "unread"} decorative />
      </span>}
    </span>
    <span className="tabular-nums">{count}</span>
  </button>;
}

export function HiddenList({ panes, until, colors, status, onOpen, onShow, onChange, onClose }: {
  panes: readonly HelmPane[];
  until: ReadonlyMap<string, string>;
  colors: ReadonlyMap<string, IdentityColor>;
  status(pane: HelmPane): ReactNode;
  onOpen(pane: HelmPane): void;
  onShow(pane: HelmPane): void;
  onChange(pane: HelmPane, position: ContextMenuPosition): void;
  onClose(): void;
}) {
  return <Sheet title="Hidden chats" onClose={onClose} bodyClassName="px-2 pt-2">
    <ul className={DS.surface.divided}>
      {panes.map(pane => (
        <li key={pane.sessionId} className="flex items-center gap-1 py-1 pr-1">
          <button type="button" className={cx(DS.row.stacked, "flex-1 py-2")} title="Open without showing it in Multiview" onClick={() => onOpen(pane)}>
            <span className="flex min-w-0 items-center gap-2">
              <IdentitySwatch color={colors.get(pane.sessionId)} size="md" />
              <span className="min-w-0 truncate font-medium text-text-primary">{paneTitle(pane)}</span>
              {status(pane)}
            </span>
            <span className={cx(DS.text.meta, "ml-4 mt-0.5 block truncate")}>Back {formatReturn(until.get(pane.sessionId)!)}</span>
          </button>
          <IconButton label={`Change when ${paneTitle(pane)} returns`} title="Change time" aria-haspopup="dialog" onClick={event => {
            const box = event.currentTarget.getBoundingClientRect();
            onChange(pane, { x: box.left, y: box.bottom + 4 });
          }}><AlarmClock size={15} aria-hidden="true" /></IconButton>
          <Button size="sm" aria-label={`Show ${paneTitle(pane)} now`} onClick={() => onShow(pane)}>Show now</Button>
        </li>
      ))}
    </ul>
  </Sheet>;
}
