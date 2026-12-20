import { useEffect, useRef, useState } from "react";
import { ArrowRightLeft, Loader2, RotateCw, Square, SquareCheck } from "lucide-react";
import {
  cancelSessionModelMove, fetchSessionModelMove, fetchSessionModelUsage, startSessionModelMove,
  type AppSettings, type ModelInfo,
} from "../../api";
import { useModelsQuery } from "../../hooks/queries/useModels";
import { queryClient } from "../../queryClient";
import {
  canMoveFrom, type SessionModelMoveJob, type SessionModelMoveRequest, type SessionModelMoveResult,
  type SessionModelMoveRetry, type SessionModelUsage,
} from "../../../shared/session-model-move.js";
import {
  getContextTierLabel, isCopilotContextTier, modelSupportsLongContext, modelUsesDynamicSelection,
  type CopilotContextTier,
} from "../../../shared/copilot-context.js";
import { formatReasoningEffortLabel } from "../../reasoning-effort";
import { getModelPresetSlotLabel, MODEL_PRESET_SLOTS, type ModelPresetSlot } from "../../../shared/model-presets.js";
import { DS, cx } from "../../design/tokens";
import { Button, ChoiceButton, Details, IconButton, Notice, SegmentedControl, Select, Switch, TextInput } from "../../design/primitives";
import Dialog from "../../design/Dialog";
import { settingsSectionAnchor } from "./settings-layout";

type MoveTarget = ModelPresetSlot | "custom";
const POLL_INTERVAL_MS = 1_500;
const MAX_LISTED_RESULTS = 50;

function countChats(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "chat" : "chats"}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function modelName(models: readonly ModelInfo[] | undefined, id: string): string {
  return models?.find((model) => model.id === id)?.name ?? id;
}

function MoveForm({ presets, starting, start, lastResults }: {
  presets?: AppSettings["modelPresets"];
  starting: boolean;
  lastResults?: () => void;
  start: (request: SessionModelMoveRequest) => void;
}) {
  const { data: models, error: modelsError, refetch } = useModelsQuery();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [usage, setUsage] = useState<SessionModelUsage | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [target, setTarget] = useState<MoveTarget>();
  const [customModel, setCustomModel] = useState("");
  const [customEffort, setCustomEffort] = useState("");
  const [customContext, setCustomContext] = useState<CopilotContextTier>();
  const usageRequest = useRef(0);

  const loadUsage = async (refresh: boolean, archived: boolean) => {
    const request = ++usageRequest.current;
    setUsage(null);
    setUsageError(null);
    try {
      const next = await fetchSessionModelUsage({ refresh, includeArchived: archived });
      if (request !== usageRequest.current) return;
      setUsage(next);
      setSelected((current) => current.filter((id) => next.models.some((entry) => entry.model === id)));
      setFilter("");
    } catch (error) {
      if (request === usageRequest.current) setUsageError(errorText(error));
    }
  };
  useEffect(() => {
    void loadUsage(false, false);
    return () => { usageRequest.current++; };
  }, []);

  const available = (models ?? []).filter((model) => model.policy?.state !== "disabled")
    .sort((left, right) => left.name.localeCompare(right.name));
  const preset = target && target !== "custom" ? presets?.[target] : undefined;
  const destination = available.find((model) => model.id === (target === "custom" ? customModel : preset?.model));
  const efforts = destination?.supportedReasoningEfforts ?? [];
  const hasContext = modelSupportsLongContext(destination) && !modelUsesDynamicSelection(destination);
  const effort = preset ? preset.reasoningEffort : customEffort;
  const reasoningEffort = effort && efforts.includes(effort) ? effort : undefined;
  const contextTier = hasContext ? (preset ? preset.contextTier ?? "default" : customContext) : undefined;
  const targetOptions = [
    ...MODEL_PRESET_SLOTS.map((slot) => {
      const model = available.find((entry) => entry.id === presets?.[slot]?.model);
      return { value: slot, label: getModelPresetSlotLabel(slot), disabled: !model, title: model?.name ?? "Set this tier first" };
    }),
    { value: "custom" as const, label: "Custom" },
  ];
  const query = filter.trim().toLowerCase();
  const entries = usage?.models ?? [];
  const shown = entries.filter(({ model }) => `${model} ${modelName(models, model)}`.toLowerCase().includes(query));
  const checked = entries.filter(({ model }) => selected.includes(model));
  const sources = checked.filter(({ model }) => !destination || canMoveFrom(model, destination.id, reasoningEffort, contextTier));
  const count = sources.reduce((sum, entry) => sum + entry.sessionCount, 0);
  const busy = sources.reduce((sum, entry) => sum + entry.busyCount, 0);
  const omitted = checked.length > sources.length;

  return <>
    <div className="min-h-0 space-y-4 overflow-y-auto px-4 pb-4 sm:px-5">
      <section aria-label="Source models">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2">
          <h3 className={DS.text.sectionLabel}>From models</h3>
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" disabled={starting || shown.every(({ model }) => selected.includes(model))}
              onClick={() => setSelected([...new Set([...selected, ...shown.map(({ model }) => model)])])}>
              {query ? "Select shown" : "Select all"}
            </Button>
            <Button size="sm" variant="ghost" disabled={starting || !checked.length} onClick={() => setSelected([])}>Clear</Button>
            <IconButton label="Refresh chat counts" disabled={starting || !usage} onClick={() => void loadUsage(true, includeArchived)}>
              <RotateCw size={15} />
            </IconButton>
          </div>
        </div>
        {entries.length > 10 && <TextInput type="search" className="mb-2 w-full" aria-label="Filter models" placeholder="Filter models"
          value={filter} onChange={(event) => setFilter(event.target.value)} />}
        {usageError ? (
          <Notice tone="danger" title="Could not count chats"
            action={<Button size="sm" onClick={() => void loadUsage(true, includeArchived)}>Retry</Button>}>{usageError}</Notice>
        ) : !usage ? (
          <p role="status" className={cx(DS.field.help, "flex items-center gap-2 py-2")}>
            <Loader2 size={14} className="animate-spin motion-reduce:animate-none" /> Counting chats…
          </p>
        ) : shown.length === 0 ? (
          <p className={cx(DS.field.help, "py-2")}>{query ? "No matching models" : "No chats with a known model"}</p>
        ) : (
          <div role="group" aria-label="From models" className="-m-1 grid max-h-[32dvh] grid-cols-1 gap-1.5 overflow-y-auto p-1 sm:grid-cols-2">
            {shown.map(({ model, sessionCount }) => {
              const name = modelName(models, model);
              const active = selected.includes(model);
              const Mark = active ? SquareCheck : Square;
              return <ChoiceButton key={model} selected={active} disabled={starting} className="min-w-0" title={model}
                aria-label={`${name}, ${countChats(sessionCount)}`}
                onClick={() => setSelected(active ? selected.filter((id) => id !== model) : [...selected, model])}>
                <Mark size={15} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">{name}</span>
                <span className={DS.text.meta}>{sessionCount.toLocaleString()}</span>
              </ChoiceButton>;
            })}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Switch id="model-move-archived" checked={includeArchived} disabled={starting} onChange={(event) => {
            setIncludeArchived(event.target.checked);
            void loadUsage(false, event.target.checked);
          }} />
          <label className="cursor-pointer text-xs text-text-secondary" htmlFor="model-move-archived">Include archived chats and tasks</label>
          {lastResults && <Button size="sm" variant="ghost" className="ml-auto" disabled={starting} onClick={lastResults}>Last results</Button>}
        </div>
        {usage && usage.unknownCount > 0 && <p className={cx(DS.field.help, "mt-2")}>Unknown model: {countChats(usage.unknownCount)} excluded.</p>}
      </section>

      <section aria-label="Destination" className="space-y-2">
        <h3 className={DS.text.sectionLabel}>To tier or model</h3>
        <SegmentedControl<MoveTarget> ariaLabel="Move to" options={targetOptions} value={target} fullWidth disabled={starting} onChange={setTarget} />
        {modelsError && <Notice tone="danger" title="Could not load models" action={<Button size="sm" onClick={() => void refetch()}>Retry</Button>}>
          {errorText(modelsError)}
        </Notice>}
        {target === "custom" && <>
          <Select id="model-move-to" aria-label="Destination model" className="w-full" value={destination?.id ?? ""} disabled={starting}
            onChange={(event) => { setCustomModel(event.target.value); setCustomEffort(""); setCustomContext(undefined); }}>
            <option value="">Choose a model</option>
            {available.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </Select>
          <div className="grid gap-2 sm:grid-cols-2">
            {efforts.length > 0 && <label className={cx(DS.field.help, "min-w-0")}>Effort
              <Select className="mt-1 w-full" value={reasoningEffort ?? ""} disabled={starting} onChange={(event) => setCustomEffort(event.target.value)}>
                <option value="">Keep each chat's</option>
                {efforts.map((value) => <option key={value} value={value}>{formatReasoningEffortLabel(value, destination) ?? value}</option>)}
              </Select>
            </label>}
            {hasContext && <label className={cx(DS.field.help, "min-w-0")}>Context
              <Select className="mt-1 w-full" value={contextTier ?? ""} disabled={starting}
                onChange={(event) => setCustomContext(isCopilotContextTier(event.target.value) ? event.target.value : undefined)}>
                <option value="">Keep each chat's size</option>
                <option value="default">{getContextTierLabel(destination, "default") ?? "Standard context"}</option>
                <option value="long_context">{getContextTierLabel(destination, "long_context") ?? "Long context"}</option>
              </Select>
            </label>}
          </div>
        </>}
      </section>
    </div>
    <div className="flex shrink-0 flex-col gap-3 border-t border-border px-4 py-3 sm:flex-row sm:items-center sm:px-5">
      <div role="status" className="min-w-0 flex-1 space-y-1 break-words">
        {destination && <p className="text-[13px] font-medium text-text-primary">{[
          destination.name,
          formatReasoningEffortLabel(reasoningEffort, destination) ?? (preset && efforts.length ? "each chat's effort" : undefined),
          contextTier && getContextTierLabel(destination, contextTier),
        ].filter(Boolean).join(" · ")}</p>}
        {omitted && <p className={DS.field.help}>Chats already on {destination?.name} are excluded.</p>}
        {query && checked.length > 0 && <p className={DS.field.help}>{checked.length} selected across all models</p>}
        <p className={DS.field.help}>Busy{busy > 0 ? ` (${busy.toLocaleString()})` : ""} and oversized chats are skipped.</p>
      </div>
      <Button variant="primary" disabled={starting || !count || !destination} onClick={() => {
        if (!destination || !count) return;
        start({
          fromModels: sources.map(({ model }) => model), toModel: destination.id,
          ...(includeArchived ? { includeArchived } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}), ...(contextTier ? { contextTier } : {}),
        });
      }}>{starting ? "Starting…" : count ? `Move ${countChats(count)}` : "Move chats"}</Button>
    </div>
  </>;
}

function describeResult(result: SessionModelMoveResult): string {
  switch (result.outcome) {
    case "busy": return "Busy";
    case "needs-compaction": return result.detail ? `Too long (${result.detail})` : "Too long for the new model";
    case "changed": return result.detail ?? "Changed since the count";
    default: return result.detail ?? "Failed";
  }
}

function MoveReport({ job, from, to, starting, retry, reset, close }: {
  job: SessionModelMoveJob; from: string; to: string; starting: boolean;
  retry: (compact: boolean) => void; reset: () => void; close: () => void;
}) {
  const { moved, busy, changed, failed, "needs-compaction": tooLong } = job.counts;
  const untried = job.total - job.processed;
  const retryable = busy + failed + untried;
  const leftovers = [
    busy && `${busy.toLocaleString()} busy`, tooLong && `${tooLong.toLocaleString()} too long for ${to}`,
    changed && `${changed.toLocaleString()} changed since the count`, failed && `${failed.toLocaleString()} failed`,
    untried && `${untried.toLocaleString()} not tried`,
  ].filter(Boolean);
  const skipped = job.results.filter((result) => result.outcome !== "moved");
  const outcome = job.total === 0 ? "No matching chats" : `Moved ${moved.toLocaleString()} of ${countChats(job.total)} from ${from} to ${to}`;
  return <>
    <Notice tone={leftovers.length ? "warning" : "success"} title={job.status === "completed" ? outcome : `Stopped early. ${outcome}`}>
      {leftovers.length > 0 && <p>Left as they were: {leftovers.join(", ")}.</p>}
      {job.stopReason && <p className="break-words">{job.stopReason}</p>}
    </Notice>
    {skipped.length > 0 && (
      <Details label="Chats that did not move" detail={skipped.length.toLocaleString()}>
        <ul className={cx(DS.surface.divided, "pt-1 text-xs")}>
          {skipped.slice(0, MAX_LISTED_RESULTS).map((result) => (
            <li key={result.sessionId} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5">
              <span className="min-w-0 truncate text-text-primary">{result.title ?? result.sessionId.slice(0, 8)}</span>
              <span className="min-w-0 break-words text-text-secondary">{describeResult(result)}</span>
            </li>
          ))}
        </ul>
        {skipped.length > MAX_LISTED_RESULTS && <p className={DS.field.help}>And {(skipped.length - MAX_LISTED_RESULTS).toLocaleString()} more.</p>}
      </Details>
    )}
    {tooLong > 0 && <p className={DS.field.help}>Compaction summarizes older messages and costs a model call.</p>}
    <div className="flex flex-wrap items-center gap-2">
      {tooLong > 0 && <Button disabled={starting} onClick={() => retry(true)}>Compact and move {countChats(tooLong)}</Button>}
      {retryable > 0 && <Button disabled={starting} onClick={() => retry(false)}>Retry {countChats(retryable)}</Button>}
      <Button variant="ghost" disabled={starting} onClick={reset}>Move other chats</Button>
      <Button className="ml-auto" disabled={starting} onClick={close}>Done</Button>
    </div>
  </>;
}

export function ModelMoveTool({ presets, open, onOpenChange }: {
  presets?: AppSettings["modelPresets"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: models } = useModelsQuery();
  const [job, setJob] = useState<SessionModelMoveJob | null>(null);
  const [lastJob, setLastJob] = useState<SessionModelMoveJob | null>(null);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = job?.status === "running";

  // Discover a move from another tab or a script without counting chats on every Settings visit.
  useEffect(() => {
    if (starting || job) return;
    let current = true;
    void fetchSessionModelMove().then((state) => {
      if (!current) return;
      if (state.job?.status === "running") setJob(state.job);
      else setLastJob(state.job);
    }).catch((cause: unknown) => { if (current) setError(errorText(cause)); });
    return () => { current = false; };
  }, [open, starting, job]);

  useEffect(() => {
    if (!job) return;
    if (!running) {
      void queryClient.invalidateQueries({ queryKey: ["session-model"] });
      return;
    }
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await fetchSessionModelMove();
        if (!current) return;
        setJob(next.job);
        if (next.job) setError(null);
        if (!next.job) {
          setError("The server restarted before the move finished. Chats already moved stay moved.");
          void queryClient.invalidateQueries({ queryKey: ["session-model"] });
        }
      } catch (cause) {
        if (current) {
          setError(errorText(cause));
          timer = setTimeout(poll, POLL_INTERVAL_MS);
        }
      }
    };
    timer = setTimeout(poll, POLL_INTERVAL_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [job, running]);

  const start = async (request: SessionModelMoveRequest | SessionModelMoveRetry) => {
    setStarting(true);
    setError(null);
    try {
      setJob(await startSessionModelMove(request));
      setLastJob(null);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setStarting(false);
    }
  };
  const stop = async () => {
    if (!job) return;
    setStopping(true);
    setError(null);
    try {
      const state = await cancelSessionModelMove(job.id);
      setJob((current) => current?.status === "running" && current.id === job?.id ? state.job : current);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setStopping(false);
    }
  };
  const reset = () => { setJob(null); setError(null); };
  const close = () => {
    if (!running) reset();
    onOpenChange(false);
  };
  const names = job ? (job.fromModels ?? [job.fromModel]).map((id) => modelName(models, id)) : [];
  const from = names.length > 2 ? `${names.length} models` : names.join(" and ");
  const to = job ? modelName(models, job.toModel) : "";

  return <>
    <Button id={settingsSectionAnchor("models-move")} aria-haspopup="dialog" icon={<ArrowRightLeft size={15} />}
      onClick={() => onOpenChange(true)}>
      Move chats{job && (running ? ` · ${job.processed.toLocaleString()} of ${job.total.toLocaleString()}` : " · Results")}
    </Button>
    {open && <Dialog title="Move chats" contained pending={starting} onClose={close}>
      {error && <Notice tone="danger" className="mx-4 mb-2">{error}</Notice>}
      {!job ? <MoveForm presets={presets} starting={starting} start={start}
        lastResults={lastJob ? () => { setError(null); setJob(lastJob); } : undefined} /> : (
        <div className="min-h-0 space-y-3 overflow-y-auto break-words px-4 pb-4 sm:px-5">
          {job.includeArchived && <p className={DS.field.help}>Includes archived chats and tasks</p>}
          {running ? <>
            <p className={DS.text.sectionLabel}>Moving chats from {from} to {to}</p>
            <div className={DS.meter.track}>
              <div className={cx(DS.meter.fill, "transition-[width] duration-500 motion-reduce:transition-none")}
                style={{ width: `${Math.max(2, job.processed / Math.max(1, job.total) * 100)}%` }} />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span role="status" className={DS.text.meta}>{job.processed.toLocaleString()} of {countChats(job.total)}</span>
              <Button onClick={() => void stop()} disabled={stopping || job.cancelRequested}>
                {stopping || job.cancelRequested ? "Stopping…" : "Stop"}
              </Button>
            </div>
            <p className={DS.field.help}>Closing keeps it running. Stopping leaves moved chats in place.</p>
          </> : <MoveReport job={job} from={from} to={to} starting={starting} reset={reset} close={close}
            retry={(compact) => void start({ retryJobId: job.id, compact })} />}
        </div>
      )}
    </Dialog>}
  </>;
}
