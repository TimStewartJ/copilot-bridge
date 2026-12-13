import { useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import { bridgeLinkToAppPath, formatBridgeLink, parseBridgeLink } from "../../../shared/bridge-links.js";
import { DS, cx } from "../../design/tokens";
import { DisclosureRow, StatusIcon } from "../../design/primitives";
import { useSessionsQuery } from "../../hooks/queries/useSessions";
import { coordinationKey, describeCoordination, type CoordinationEntry } from "../../lib/coordination";
import ToolCallBlock from "../ToolCallBlock";
import { useChatRunActive } from "./chat-run-context";
import { useAgentNameResolver, useTranscriptAgents } from "./transcript-agents-context";

function useRows(entries: CoordinationEntry[]) {
  const runActive = useChatRunActive();
  const agentName = useAgentNameResolver();
  const { directory } = useTranscriptAgents();
  const { data: sessions } = useSessionsQuery(false, { enabled: false });
  return useMemo(() => entries.map((entry) => {
    const row = describeCoordination(entry, agentName, runActive);
    const session = row.sessionId ? sessions?.find((item) => item.sessionId === row.sessionId) : undefined;
    const name = row.direction === "self"
      ? ""
      : row.name || session?.summary?.trim() || (row.sessionId ? `Chat ${row.sessionId.slice(0, 8)}` : "Agent");
    const chat = row.sessionId ? parseBridgeLink(formatBridgeLink({ kind: "session", sessionId: row.sessionId })) : null;
    const to = chat?.kind === "session" ? bridgeLinkToAppPath({ ...chat, taskId: session?.linkedTaskIds?.[0] }) : undefined;
    const peerAgent = entry.type === "coordination" && row.sessionId ? entry.coordination.sender.agentId : undefined;
    const parentId = entry.type === "tool" ? entry.toolCall.parentToolCallId : undefined;
    const actor = parentId && (directory.byToolCallId.get(parentId)?.name ?? "Subagent");
    const action = `${actor ? `${actor} · ` : ""}${row.label}${row.direction === "watch" || row.direction === "self" ? "" : ` ${row.direction}`}`;
    const participant = peerAgent ? `Subagent ${peerAgent.slice(-8)} in ${name}` : name;
    return { ...row, entry, name, to, action, participant, peerAgent };
  }), [entries, agentName, runActive, sessions, directory]);
}

type Row = ReturnType<typeof useRows>[number];

function CoordinationMessage({ row, single, target, anchors }: {
  row: Row;
  single: boolean;
  target: string | null;
  anchors: Map<string, HTMLDivElement>;
}) {
  const { entry, name, to, question } = row;
  const sourceId = entry.sourceEventId ?? entry.id;
  const identity = to ? (
    <Link to={to} aria-label={`Open chat: ${name}`} className={cx("rounded-sm text-accent hover:underline", DS.focus)}>
      {single && !question && !row.peerAgent ? `Open ${name}` : name}
      <ArrowUpRight className="ml-0.5 inline-block align-text-top" size={13} aria-hidden="true" />
    </Link>
  ) : name;
  return (
    <div
      data-source-event-id={sourceId}
      ref={(node) => {
        if (!sourceId) return;
        if (node) anchors.set(sourceId, node);
        else anchors.delete(sourceId);
      }}
      className={cx("min-w-0 [overflow-wrap:anywhere]", target === sourceId && "bg-warning/10 ring-1 ring-inset ring-warning/30")}
    >
      <div className={cx("text-[13px] text-text-secondary", question && "flex items-baseline gap-1.5")}>
        {question && <StatusIcon kind="needs-input" decorative />}
        <span>
          {(!single || question) && <span className={cx("font-medium", question && "text-accent")}>{row.action} </span>}
          {row.peerAgent && `Subagent ${row.peerAgent} in `}{identity}
          {(!single || question) && row.status && <span className={cx(DS.text.meta, row.failed && DS.tone.danger)}> · {row.status}</span>}
        </span>
      </div>
      <div className={question ? DS.rail : "mt-1"}>
        {row.content && <div className="whitespace-pre-wrap text-sm leading-relaxed text-text-primary">{row.content}</div>}
        {entry.type === "tool" && <ToolCallBlock toolCall={entry.toolCall} detailsOnly />}
      </div>
    </div>
  );
}

export default function CoordinationBlock({ entries, expanded, onToggle, target, anchors }: {
  entries: CoordinationEntry[];
  expanded: boolean;
  onToggle: () => void;
  target: string | null;
  anchors: Map<string, HTMLDivElement>;
}) {
  const rows = useRows(entries);
  const first = rows[0];
  if (!first) return null;
  if (first.question) return <CoordinationMessage row={first} single target={target} anchors={anchors} />;

  const single = rows.length === 1;
  const direction = first.direction !== "watch" && rows.every((row) => row.direction === first.direction)
    ? first.direction : "with";
  const names = [...new Set(rows.map((row) => row.participant).filter(Boolean))];
  const label = single
    ? (first.participant ? `${first.action} ${first.participant}` : first.action)
    : `${rows.length} messages ${direction} ${names.join(", ") || "Agent"}`;
  const failures = rows.filter((row) => row.failed).length;
  const status = single ? first.status : failures ? "Needs review" : undefined;
  return (
    <DisclosureRow inline expanded={expanded} onToggle={onToggle} label={label} title={label}
      className="[&>button:hover>svg]:text-text-muted"
      meta={status && <span className={failures ? DS.tone.danger : undefined}>{status}</span>}>
      <div className="space-y-3">
        {rows.map((row) => (
          <CoordinationMessage key={coordinationKey(row.entry)} row={row} single={single} target={target} anchors={anchors} />
        ))}
      </div>
    </DisclosureRow>
  );
}
