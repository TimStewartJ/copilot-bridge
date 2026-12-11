import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Check, Copy, FlaskConical, Pause, Pencil, Play, RotateCcw, Send } from "lucide-react";
import {
  getSessionRunState,
  testTrigger,
  type TriggerChat,
  type TriggerCheckSpec,
  type TriggerCheckTestResult,
  type TriggerView,
  type TriggerWorkerRun,
} from "../../api";
import { DEFER_CHECKPOINT_MAX_BYTES, type DeferCheckpoint } from "../../../shared/defer-checkpoint.js";
import { Button, DisclosureRow, EmptyHint, Field, FieldList, IconButton, MetaLine, Notice, StatRow, StatusIcon } from "../../design/primitives";
import { DS, cx, type DsStatusKind } from "../../design/tokens";
import { useModelRolesQuery } from "../../hooks/queries/useModels";
import { usePlaybooksQuery } from "../../hooks/queries/usePlaybooks";
import { useTasksQuery } from "../../hooks/queries/useTasks";
import { useTriggerChatsQuery, useTriggerRunsQuery, type TriggerAction } from "../../hooks/queries/useTriggers";
import { writeClipboardText } from "../../lib/clipboard";
import { haptic } from "../../lib/haptics";
import { playbookIdLabel } from "../../lib/playbooks";
import { getSessionPath } from "../../lib/session-path";
import { isTriggerLive, pluralize, TRIGGER_CHECK_OUTCOME_LABEL, TRIGGER_THEN_LABEL } from "../../lib/trigger-presentation";
import { formatUsageCredits, formatUsageNumber } from "../../lib/usage-presentation";
import { timeAgo } from "../../time";
import JsonTree from "../shared/JsonTree";
import { describeTriggerTier, SAME_AS_NEW_CHATS, useAvailableModels } from "./trigger-models";
import { triggerActivityLine, TriggerFlow, TriggerPulse } from "./TriggerParts";

const CHECKPOINT_NEAR_LIMIT_RATIO = 0.8;
const COPY_FEEDBACK_MS = 2_000;

interface TriggerDetailProps {
  trigger: TriggerView;
  onAction: (action: TriggerAction, id: string) => Promise<void>;
  /** Shown under More when the surface has an editor for this trigger. */
  onEdit?: () => void;
  onDeleted?: () => void;
  onSelectSession?: (sessionId: string) => void;
  /** Opened under its own row, which already shows its status and next run. */
  inline?: boolean;
}

/** Everything about one trigger: where it stands and what it does up top, the rest a click away. */
export default function TriggerDetail({ trigger, onAction, onEdit, onDeleted, onSelectSession, inline = false }: TriggerDetailProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const live = isTriggerLive(trigger.status);
  const resend = trigger.failedDelivery === true && trigger.status !== "paused";
  const restart = trigger.canReactivate && !live;
  const startsChats = trigger.then === "new_chat" || trigger.then === "new_task";
  const hasWorkerRuns = trigger.then === "worker" || trigger.then === "message" || Boolean(trigger.decision);

  async function act(action: TriggerAction) {
    setPending(true);
    setError("");
    try {
      await onAction(action, trigger.id);
      if (action === "delete") {
        haptic("success");
        onDeleted?.();
      }
    } catch (cause) {
      haptic("error");
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-5">
      <TriggerPulse trigger={trigger} barOnly={inline} />
      <TriggerFlow trigger={trigger} />
      <StatRow stats={triggerStats(trigger)} />

      {trigger.lastError && (
        <Notice tone={live ? "warning" : "danger"} icon={<AlertTriangle size={12} />} title={live ? "Last run had a problem" : "Stopped on an error"}>
          <span className="break-words">{trigger.lastError}</span>
        </Notice>
      )}
      {resend && (
        <Notice
          tone="warning"
          icon={<AlertTriangle size={12} />}
          title="Its last result did not reach the chat"
          action={<Button size="sm" disabled={pending} icon={<Send size={11} />} onClick={() => void act("reactivate")}>Send result again</Button>}
        />
      )}
      {error && <Notice tone="danger" title="The trigger was not changed">{error}</Notice>}

      <div className="space-y-0.5">
        <DisclosureRow label="Instructions" detail={firstLine(trigger.prompt)}>
          <p className={cx(DS.text.content, "whitespace-pre-wrap break-words pt-1")}>{trigger.prompt}</p>
        </DisclosureRow>
        {trigger.check && <CheckSection trigger={trigger} check={trigger.check} />}
        {trigger.decision && (
          <DisclosureRow label="AI decision" detail={trigger.lastCheck?.decision ? `last: ${trigger.lastCheck.decision.route}` : undefined}>
            <div className="space-y-1 pt-1">
              <p className={cx(DS.text.prose, "whitespace-pre-wrap")}>{trigger.decision.question}</p>
              <MetaLine items={[
                trigger.decision.notifyMessage && `Says “${trigger.decision.notifyMessage}”`,
                trigger.lastCheck?.decision?.route === "worker" && trigger.lastCheck.decision.reason,
              ]} />
            </div>
          </DisclosureRow>
        )}
        {trigger.checkpoint && <CheckpointSection checkpoint={trigger.checkpoint} />}
        {hasWorkerRuns && <WorkerRunsSection triggerId={trigger.id} />}
        {startsChats && <ChatsSection trigger={trigger} onSelectSession={onSelectSession} />}
        <DisclosureRow label="Settings">
          <SettingsFields trigger={trigger} />
        </DisclosureRow>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {trigger.canRun && (
          <Button disabled={pending} icon={<Play size={12} />} title={trigger.check ? "Runs it now without its check" : undefined} onClick={() => void act("run")}>
            Run now
          </Button>
        )}
        {trigger.canPause && <Button disabled={pending} icon={<Pause size={12} />} onClick={() => void act("pause")}>Pause</Button>}
        {trigger.canResume && <Button disabled={pending} icon={<Play size={12} />} onClick={() => void act("resume")}>Resume</Button>}
        {restart && <Button disabled={pending} icon={<RotateCcw size={12} />} onClick={() => void act("reactivate")}>Restart</Button>}
        <Button
          variant="ghost"
          className="ml-auto"
          aria-expanded={moreOpen}
          onClick={() => { setMoreOpen((open) => !open); setConfirmDelete(false); }}
        >
          More
        </Button>
      </div>
      {moreOpen && (
        <div className={cx(DS.motion.reveal, "flex flex-wrap items-center justify-end gap-2")}>
          {onEdit && <Button variant="ghost" disabled={pending} icon={<Pencil size={12} />} onClick={onEdit}>Edit</Button>}
          {trigger.canCancel && (
            <Button variant="ghost" disabled={pending} title="Stops it for good; Restart brings it back" onClick={() => void act("cancel")}>
              Cancel trigger
            </Button>
          )}
          <Button
            variant={confirmDelete ? "danger" : "ghost"}
            disabled={pending}
            onClick={() => confirmDelete ? void act("delete") : setConfirmDelete(true)}
          >
            {confirmDelete ? "Delete trigger and its history" : "Delete"}
          </Button>
        </div>
      )}
    </div>
  );
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] ?? "";
}

function triggerStats(trigger: TriggerView) {
  if (trigger.check) {
    return [
      { label: "Checks", value: trigger.runCount.toLocaleString() },
      { label: "Fired", value: trigger.fireCount.toLocaleString() },
      { label: "Last fired", value: trigger.lastFiredAt ? timeAgo(trigger.lastFiredAt) : "Never" },
    ];
  }
  return [
    { label: "Runs", value: trigger.maxRuns !== undefined ? `${trigger.runCount.toLocaleString()} of ${trigger.maxRuns.toLocaleString()}` : trigger.runCount.toLocaleString() },
    { label: "Last run", value: trigger.lastRunAt ? timeAgo(trigger.lastRunAt) : "Never" },
    ...(trigger.expiresAt ? [{ label: "Ends", value: timeAgo(trigger.expiresAt) }] : []),
  ];
}

// ── Check ────────────────────────────────────────────────────────

function CheckSection({ trigger, check }: { trigger: TriggerView; check: TriggerCheckSpec }) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TriggerCheckTestResult | null>(null);
  const [error, setError] = useState("");
  const { lastCheck } = trigger;

  async function test() {
    setTesting(true);
    setError("");
    try {
      setResult(await testTrigger(trigger.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTesting(false);
    }
  }

  return (
    <DisclosureRow
      label="Check"
      detail={lastCheck ? `${TRIGGER_CHECK_OUTCOME_LABEL[lastCheck.outcome]} ${timeAgo(lastCheck.at)}` : "Not run yet"}
    >
      <div className="space-y-2 pt-1">
        <code className={cx(DS.text.literal, "block break-all")}>{check.command.join(" ")}</code>
        <MetaLine items={[
          check.fireOn === "exit_code" ? "Fires on exit 10 or 11" : "Fires when its output changes",
          check.cwd && <span className="font-mono" title="Working directory">{check.cwd}</span>,
          `${check.timeoutSeconds}s timeout`,
          lastCheck?.exitCode !== undefined && `last exit ${lastCheck.exitCode}`,
          lastCheck?.actionPending && "action pending",
        ]} />
        <Button size="sm" disabled={testing} icon={<FlaskConical size={11} />} onClick={() => void test()}>
          {testing ? "Testing…" : "Test check"}
        </Button>
        {error && <Notice tone="danger" title="The check did not run">{error}</Notice>}
        {result && (
          <div className={cx(DS.surface.inset, "space-y-1 px-3 py-2")}>
            <p className={DS.text.meta}>
              Exit {result.exitCode} · {result.wouldFire ? "would fire" : "would stay quiet"} · {result.durationMs} ms
            </p>
            {result.stdout && <pre className={cx(DS.text.literal, "max-h-32 overflow-auto whitespace-pre-wrap")}>{result.stdout}</pre>}
            {result.stderr && <pre className={cx(DS.text.literal, "max-h-24 overflow-auto whitespace-pre-wrap text-error")}>{result.stderr}</pre>}
          </div>
        )}
      </div>
    </DisclosureRow>
  );
}

// ── Memory (checkpoint) ──────────────────────────────────────────

type CopyState = "idle" | "copied" | "failed";

const COPY_LABELS: Record<CopyState, string> = {
  idle: "Copy checkpoint JSON",
  copied: "Copied",
  failed: "Copy failed",
};

function CopyCheckpointButton({ checkpoint }: { checkpoint: DeferCheckpoint }) {
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestRef = useRef(0);

  useEffect(() => () => {
    requestRef.current += 1;
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = null;
  }, []);

  const copy = () => {
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = null;
    setCopyState("idle");

    const settle = (next: CopyState) => {
      if (requestRef.current !== requestId) return;
      setCopyState(next);
      resetTimerRef.current = setTimeout(() => {
        resetTimerRef.current = null;
        if (requestRef.current === requestId) setCopyState("idle");
      }, COPY_FEEDBACK_MS);
    };

    void writeClipboardText(JSON.stringify(checkpoint, null, 2)).then(
      () => settle("copied"),
      () => settle("failed"),
    );
  };

  return (
    <IconButton label={COPY_LABELS[copyState]} onClick={copy}>
      {copyState === "copied" && <Check size={13} className="text-copy-success" />}
      {copyState === "failed" && <AlertTriangle size={13} className="text-error" />}
      {copyState === "idle" && <Copy size={13} />}
    </IconButton>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  const kilobytes = bytes / 1_024;
  return `${kilobytes < 10 ? kilobytes.toFixed(1) : Math.round(kilobytes)} KB`;
}

function CheckpointSection({ checkpoint }: { checkpoint: DeferCheckpoint }) {
  const keyCount = Object.keys(checkpoint).length;
  const bytes = new TextEncoder().encode(JSON.stringify(checkpoint)).length;
  const nearLimit = bytes >= DEFER_CHECKPOINT_MAX_BYTES * CHECKPOINT_NEAR_LIMIT_RATIO;
  return (
    <DisclosureRow
      label="Memory"
      title="Private JSON the worker passes to its next run"
      detail={<span className={nearLimit ? "text-warning" : undefined}>{pluralize(keyCount, "key")} · {formatBytes(bytes)} of {formatBytes(DEFER_CHECKPOINT_MAX_BYTES)}</span>}
    >
      <div className={cx(DS.surface.detail, "mt-1 overflow-hidden")}>
        <div className="flex justify-end border-b border-border-subtle px-1 py-0.5">
          <CopyCheckpointButton checkpoint={checkpoint} />
        </div>
        <div role="region" aria-label="Checkpoint JSON" tabIndex={0} className="max-h-96 overflow-auto px-1 py-1.5">
          <JsonTree value={checkpoint} />
        </div>
      </div>
    </DisclosureRow>
  );
}

// ── Worker runs ──────────────────────────────────────────────────

const RUN_LABEL: Record<TriggerWorkerRun["action"], string> = {
  continue: "Checked, nothing to report",
  notify: "Told the chat",
  finish: "Finished quietly",
  return: "Returned to the chat",
  expired: "Expired",
  error: "Failed",
};

function runKind(run: TriggerWorkerRun): DsStatusKind {
  if (run.action === "error" || run.deliveryStatus === "failed") return "danger";
  if (run.action === "notify" || run.action === "return") return "done";
  return "closed";
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) return `${Math.max(0, Math.round(durationMs))}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1_000).toFixed(durationMs < 10_000 ? 1 : 0)}s`;
  return `${(durationMs / 60_000).toFixed(1)}m`;
}

/** A worker run on one line: what it did, when, on which model, and what it cost. */
export function WorkerRunRow({ run, label }: { run: TriggerWorkerRun; label?: string }) {
  const cancelled = run.deliveryStatus === "cancelled";
  const action = cancelled ? "Delivery cancelled" : RUN_LABEL[run.action];
  const kind = cancelled ? "closed" : runKind(run);
  const credits = run.usageCaptured
    ? run.meteredAiCredits !== undefined
      ? `${formatUsageCredits(run.meteredAiCredits)} credits`
      : run.estimatedAiCredits !== undefined ? `~${formatUsageCredits(run.estimatedAiCredits)} credits` : null
    : null;
  return (
    <div className="flex items-start gap-2.5 py-2">
      <StatusIcon kind={kind} label={action} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline justify-between gap-2">
          <span className="truncate text-[13px] text-text-primary">{label ? `${label} · ` : ""}{action}</span>
          <span className={cx(DS.text.meta, "shrink-0")} title={new Date(run.completedAt).toLocaleString()}>{timeAgo(run.completedAt)}</span>
        </div>
        <MetaLine items={[
          run.model,
          formatDuration(run.durationMs),
          run.usageCaptured && run.totalTokens !== undefined && `${formatUsageNumber(run.totalTokens)} tokens`,
          credits,
          run.deliveryStatus === "failed" && "not delivered",
        ]} />
        {(run.error || run.deliveryError) && <p className="mt-1 break-words text-xs text-error">{run.error ?? run.deliveryError}</p>}
      </div>
    </div>
  );
}

function WorkerRunsSection({ triggerId }: { triggerId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <DisclosureRow label="Worker runs" expanded={open} onToggle={setOpen}>
      {open && <WorkerRunsList triggerId={triggerId} />}
    </DisclosureRow>
  );
}

function WorkerRunsList({ triggerId }: { triggerId: string }) {
  const query = useTriggerRunsQuery(triggerId, true);
  if (query.isPending) return <EmptyHint className="py-1">Loading…</EmptyHint>;
  if (query.error) return <EmptyHint className="py-1">Runs could not load.</EmptyHint>;
  const runs = query.data.runs;
  if (runs.length === 0) return <EmptyHint className="py-1">No worker runs in the last seven days.</EmptyHint>;
  return <div className={DS.surface.divided}>{runs.map((run) => <WorkerRunRow key={run.id} run={run} />)}</div>;
}

// ── Chats it started ─────────────────────────────────────────────

function ChatsSection({ trigger, onSelectSession }: { trigger: TriggerView; onSelectSession?: (sessionId: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <DisclosureRow
      label={trigger.then === "new_task" ? "Tasks it created" : "Chats it started"}
      detail={trigger.lastRunAt ? `latest ${timeAgo(trigger.lastRunAt)}` : undefined}
      expanded={open}
      onToggle={setOpen}
    >
      {open && <TriggerChats trigger={trigger} onSelectSession={onSelectSession} />}
    </DisclosureRow>
  );
}

function TriggerChats({ trigger, onSelectSession }: { trigger: TriggerView; onSelectSession?: (sessionId: string) => void }) {
  const { data, isPending, fetchNextPage, hasNextPage, isFetchingNextPage } = useTriggerChatsQuery(trigger.id);
  const tasks = useTasksQuery().data;
  const navigate = useNavigate();
  const seen = new Set<number>();
  const chats = (data?.pages ?? [])
    .flatMap((page) => page.sessions)
    .filter((chat) => {
      if (seen.has(chat.runId)) return false;
      seen.add(chat.runId);
      return true;
    });
  const total = data?.pages[0]?.total ?? 0;
  const taskTitles = new Map((tasks ?? []).map((task) => [task.id, task.title]));

  if (isPending) return <EmptyHint className="py-1">Loading…</EmptyHint>;
  if (chats.length === 0) return <EmptyHint className="py-1">None yet.</EmptyHint>;
  return (
    <div className="space-y-0.5">
      {chats.map((chat) => {
        const createdTaskTitle = chat.createdTaskId ? taskTitles.get(chat.createdTaskId) : undefined;
        const open = chat.missing
          ? undefined
          : createdTaskTitle && chat.createdTaskId
            ? () => navigate(getSessionPath({ sessionId: chat.sessionId, taskId: chat.createdTaskId }))
            : onSelectSession && (() => onSelectSession(chat.sessionId));
        return <TriggerChatRow key={chat.runId} chat={chat} taskTitle={createdTaskTitle} onOpen={open} />;
      })}
      {hasNextPage && (
        <div className="flex items-center gap-3 pt-2">
          <Button size="sm" disabled={isFetchingNextPage} onClick={() => { void fetchNextPage(); }}>
            {isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
          <span className={DS.text.meta}>{chats.length} of {total}</span>
        </div>
      )}
    </div>
  );
}

function TriggerChatRow({ chat, taskTitle, onOpen }: { chat: TriggerChat; taskTitle?: string; onOpen?: () => void }) {
  const runState = getSessionRunState(chat);
  const status = chat.missing
    ? { kind: "closed" as const, label: "Unavailable" }
    : runState === "stalled"
      ? { kind: "warning" as const, label: "Stalled" }
      : runState === "busy"
        ? { kind: "working" as const, label: "Working" }
        : chat.archived
          ? { kind: "closed" as const, label: "Archived" }
          : { kind: "done" as const, label: "Finished" };
  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={!onOpen}
      className={cx(DS.row.base, DS.row.touch, "gap-2.5 py-2", onOpen ? DS.row.interactive : DS.row.inert)}
    >
      <StatusIcon kind={status.kind} label={status.label} />
      <span className="min-w-0 flex-1">
        <span className={cx("block truncate", chat.archived || chat.missing ? "text-text-secondary" : "text-text-primary")}>
          {chat.summary || (chat.missing ? chat.sessionId : "Untitled chat")}
        </span>
        <MetaLine items={[
          chat.recordedAtKnown === false ? "Unknown run time" : timeAgo(chat.recordedAt),
          taskTitle,
          chat.missing && "Unavailable",
          chat.archived && "Archived",
        ]} />
      </span>
    </button>
  );
}

// ── Settings ─────────────────────────────────────────────────────

function SettingsFields({ trigger }: { trigger: TriggerView }) {
  const models = useAvailableModels();
  const tiers = useModelRolesQuery().data?.tiers;
  const playbooksQuery = usePlaybooksQuery({ enabled: Boolean(trigger.playbook) });
  const startsChats = trigger.then === "new_chat" || trigger.then === "new_task";
  const tier = trigger.modelTier ? describeTriggerTier(trigger.modelTier, tiers, models) : undefined;
  const activity = triggerActivityLine(trigger);
  return (
    <FieldList className="pt-1">
      <Field label="Does">{TRIGGER_THEN_LABEL[trigger.then]}</Field>
      {trigger.then === "new_task" && <Field label="Task title">{trigger.title}</Field>}
      {trigger.when.kind === "cron" && (
        <Field label="Schedule"><code className={DS.text.literal}>{trigger.when.cron}</code> · {trigger.when.timezone}</Field>
      )}
      {startsChats && (
        <Field label="AI model">
          <span title={tier?.model}>{tier ? tier.model ? tier.label : `${tier.label}, runs as new chats` : SAME_AS_NEW_CHATS}</span>
        </Field>
      )}
      {startsChats && <Field label="Playbook" empty="None">{playbookIdLabel(trigger.playbook, playbooksQuery.data)}</Field>}
      {trigger.then === "new_chat" && <Field label="Keeps" empty="All chats">{trigger.keepChats !== undefined ? pluralize(trigger.keepChats, "chat") : undefined}</Field>}
      <Field label="Runs" empty="None yet">{activity}</Field>
      <Field label="Limit" empty="None">{trigger.maxRuns !== undefined ? pluralize(trigger.maxRuns, "run") : undefined}</Field>
      <Field label="Ends" empty="Never">
        {trigger.expiresAt && <span title={trigger.expiresAt}>{new Date(trigger.expiresAt).toLocaleString()}</span>}
      </Field>
      <Field label="Created"><span title={trigger.createdAt}>{new Date(trigger.createdAt).toLocaleDateString()}</span></Field>
      <Field label="ID"><code className={cx(DS.text.literal, "break-all")}>{trigger.id}</code></Field>
    </FieldList>
  );
}
