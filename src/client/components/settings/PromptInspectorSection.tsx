import { useCallback, useId, useMemo, useState } from "react";
import { hashKey } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown } from "lucide-react";
import Sheet from "../../design/Sheet";
import {
  Button, DisclosureRow, EmptyHint, Notice, SegmentedControl, SettingList, SettingRow, StatusIcon, Switch, TextInput,
} from "../../design/primitives";
import { DS, cx } from "../../design/tokens";
import { taskTagIds, useDefaultMcpServers } from "../../hooks/queries/useDefaultMcpServers";
import { useModelRolesQuery, useModelsQuery } from "../../hooks/queries/useModels";
import { usePromptCapture } from "../../hooks/queries/usePromptCapture";
import { usePromptOverrides } from "../../hooks/queries/usePromptOverrides";
import { useSettingsQuery, useSettingsWriter } from "../../hooks/queries/useSettings";
import { useTasksQuery } from "../../hooks/queries/useTasks";
import { useElapsedLabel } from "../../hooks/useElapsedLabel";
import { getSelectableModels } from "../../lib/new-session-launch";
import { PromptCaptureFailure } from "../../prompt-inspector-api";
import ContextTaskPicker from "../ContextTaskPicker";
import { LaunchModelSelect } from "../shared/LaunchOptionControls";
import { PromptCaptureResult } from "./PromptCaptureResult";
import {
  buildCaptureRequest,
  ERROR_COPY,
  isServerOn,
  matchesText,
  mergeKnownTools,
  ORIGIN_LABEL,
  promptSettings,
  type KnownTool,
  type PromptChoices,
} from "./prompt-inspector-model";
import { settingsSectionAnchor } from "./settings-layout";
import { SettingsSection } from "./SettingsSection";

const INITIAL_CHOICES: PromptChoices = { chatType: "task", taskId: null, model: "", serverSwitches: {}, disabledTools: [] };

function SwitchRow({ label, detail, checked, disabled, onChange }: {
  label: string;
  detail?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-h-10 min-w-0 items-center justify-between gap-3 py-1">
      <label htmlFor={id} className={cx(DS.text.rowLabel, "min-w-0 [overflow-wrap:anywhere]")}>
        {label}{detail && <span className="text-text-faint"> · {detail}</span>}
      </label>
      <Switch id={id} checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
    </div>
  );
}

function ToolSwitches({ tools, disabledTools, onChange }: {
  tools: readonly KnownTool[];
  disabledTools: readonly string[];
  onChange: (disabledTools: string[]) => void;
}) {
  const [search, setSearch] = useState("");
  const shown = tools.filter((tool) => matchesText(search, tool.name, tool.server));
  return (
    <div className="space-y-2 py-1">
      <div className="flex min-w-0 items-center gap-2">
        <TextInput type="search" aria-label="Find a tool to switch" placeholder="Find a tool" value={search}
          onChange={(event) => setSearch(event.target.value)} />
        {disabledTools.length > 0 && <Button variant="ghost" onClick={() => onChange([])}>All on</Button>}
      </div>
      {shown.length === 0 && <EmptyHint>No tools found.</EmptyHint>}
      <div className={cx(DS.surface.divided, "max-h-80 overflow-y-auto px-2")}>
        {shown.map((tool) => (
          <SwitchRow key={tool.name} label={tool.name} detail={tool.server ?? (tool.origin && ORIGIN_LABEL[tool.origin])}
            checked={!disabledTools.includes(tool.name)}
            onChange={(on) => onChange(on ? disabledTools.filter((name) => name !== tool.name) : [...disabledTools, tool.name])} />
        ))}
      </div>
    </div>
  );
}

function CaptureError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const copy = error instanceof PromptCaptureFailure
    ? ERROR_COPY[error.code]
    : { title: "Couldn't reach the Bridge", fix: "Check the connection, then retry.", showDetail: false };
  return (
    <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />} title={copy.title}
      action={<Button size="sm" onClick={onRetry}>Retry</Button>}>
      <p>{copy.fix}</p>
      {copy.showDetail && error.message && <p className="mt-1 [overflow-wrap:anywhere]">{error.message}</p>}
    </Notice>
  );
}

/** Shows exactly what a new chat's agent is sent, for a setup that is never saved; edits are. */
export function PromptInspectorSection() {
  const id = useId();
  const [choices, setChoices] = useState(INITIAL_CHOICES);
  const [knownTools, setKnownTools] = useState<KnownTool[]>([]);
  const [pickingTask, setPickingTask] = useState(false);
  const update = (changes: Partial<PromptChoices>) => setChoices((current) => ({ ...current, ...changes }));

  const tasksQuery = useTasksQuery();
  const tasks = tasksQuery.data ?? [];
  const models = useModelsQuery();
  const roles = useModelRolesQuery();
  const availableModels = useMemo(() => getSelectableModels(models.data ?? []), [models.data]);
  const newChatModelId = roles.data?.roles.find((role) => role.role === "chat")?.model;
  const newChatModel = availableModels.find((model) => model.id === newChatModelId)?.name ?? newChatModelId;

  const task = choices.chatType === "task" ? tasks.find((candidate) => candidate.id === choices.taskId) : undefined;
  const mcp = useDefaultMcpServers(choices.chatType, task ? taskTagIds(tasks, task.id) : []);
  const serversOn = mcp.servers.filter((server) => isServerOn(server.id, choices, mcp.defaultIds)).length;

  const { data: settings } = useSettingsQuery();
  // A capture taken during a save could miss it.
  const settingsSaving = useSettingsWriter().pendingKeys.size > 0;
  const overrides = usePromptOverrides();
  const { captured, revision } = overrides;
  const context = useMemo(() => hashKey([promptSettings(settings), revision]), [settings, revision]);

  const { disabledTools } = choices;
  const onCaptured = useCallback((next: Parameters<typeof mergeKnownTools>[1]) => {
    setKnownTools((known) => mergeKnownTools(known, next, disabledTools));
    captured();
  }, [captured, disabledTools]);
  const { run, cancel, isPending, error, startedAt, capture, isStale } = usePromptCapture(
    buildCaptureRequest(choices, mcp.servers, mcp.defaultIds),
    context,
    onCaptured,
  );
  const runDisabled = isPending || settingsSaving;
  const elapsed = useElapsedLabel(startedAt, isPending);

  const pickTask = (taskId: string | null) => {
    update({ taskId, serverSwitches: {} });
    setPickingTask(false);
  };

  return (
    <SettingsSection id={settingsSectionAnchor("prompt-inspector")} title="What the agent sees" description="For a new chat. Setup choices aren't saved; edits are.">
      <SettingList>
        <SettingRow label="Chat type" control={(
          <SegmentedControl ariaLabel="Chat type" value={choices.chatType}
            onChange={(chatType) => update({ chatType, serverSwitches: {} })}
            options={[{ value: "task", label: "Task chat" }, { value: "helm", label: "Helm" }]} />
        )} />
        {choices.chatType === "task" && (
          <SettingRow label="Task" control={(
            <div className={DS.setting.field}>
              <Button fullWidth className="min-w-0 justify-between" aria-haspopup="dialog" onClick={() => setPickingTask(true)}
                aria-label={`Task: ${task?.title ?? "No task"}`}>
                <span className="min-w-0 truncate">{task?.title ?? "No task"}</span>
                <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
              </Button>
            </div>
          )}>
            {tasksQuery.isError && !tasksQuery.data && (
              <Notice tone="danger" title="Tasks couldn't load"
                action={<Button size="sm" onClick={() => tasksQuery.refetch()}>Retry</Button>} />
            )}
          </SettingRow>
        )}
        <SettingRow label="Model" htmlFor={`${id}-model`} control={(
          <div className={DS.setting.field}>
            <LaunchModelSelect id={`${id}-model`} ariaLabel="Model" models={availableModels} value={choices.model}
              placeholderLabel={newChatModel ? `New chats (${newChatModel})` : "New-chat model"}
              onChange={(model) => update({ model })} />
          </div>
        )}>
          {models.isError && !models.data && (
            <Notice tone="danger" title="Models couldn't load"
              action={<Button size="sm" onClick={() => models.refetch()}>Retry</Button>} />
          )}
        </SettingRow>
        <SettingRow label="MCP servers">
          {mcp.failed ? (
            <Notice tone="danger" title="MCP servers couldn't load" action={<Button size="sm" onClick={mcp.retry}>Retry</Button>} />
          ) : !mcp.ready ? <EmptyHint>Loading…</EmptyHint>
            : (
              <DisclosureRow className="[&>button]:min-h-10 md:[&>button]:min-h-7"
                label={<><span className="sr-only">MCP servers: </span>{serversOn} of {mcp.servers.length} on</>}>
                <div className={DS.surface.divided}>
                  {mcp.servers.map((server) => (
                    <SwitchRow key={server.id} label={server.name} checked={isServerOn(server.id, choices, mcp.defaultIds)}
                      onChange={(on) => update({ serverSwitches: { ...choices.serverSwitches, [server.id]: on } })} />
                  ))}
                </div>
              </DisclosureRow>
            )}
        </SettingRow>
        <SettingRow label="Tools">
          {knownTools.length === 0 ? <EmptyHint>Listed after the first capture.</EmptyHint> : (
            <DisclosureRow className="[&>button]:min-h-10 md:[&>button]:min-h-7"
              label={<><span className="sr-only">Tools: </span>{knownTools.length - disabledTools.length} of {knownTools.length} on</>}>
              <ToolSwitches tools={knownTools} disabledTools={disabledTools} onChange={(next) => update({ disabledTools: next })} />
            </DisclosureRow>
          )}
        </SettingRow>
      </SettingList>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button onClick={run} disabled={runDisabled} icon={isPending ? <StatusIcon kind="working" decorative /> : undefined}>
          {isPending ? "Capturing…" : "Show prompt"}
        </Button>
        {isPending && <Button variant="ghost" onClick={cancel}>Cancel</Button>}
        {elapsed && <span aria-hidden="true" className={DS.text.meta}>{elapsed}</span>}
        <span role="status" className="sr-only">
          {isPending ? "Capturing the prompt" : capture && !isStale && !error ? "Prompt ready" : ""}
        </span>
      </div>

      {(error || capture) && (
        <div className="mt-4 min-w-0 space-y-3">
          {error && <CaptureError error={error} onRetry={run} />}
          {capture && isStale && (
            <Notice tone="warning" icon={<AlertTriangle size={14} aria-hidden="true" />} title="Out of date"
              action={<Button size="sm" disabled={runDisabled} onClick={run}>Show prompt</Button>}>
              Choices, settings or edits changed after this capture.
            </Notice>
          )}
          {capture && <PromptCaptureResult capture={capture} overrides={overrides} onShowPrompt={run} showPromptDisabled={runDisabled} />}
        </div>
      )}

      {pickingTask && (
        <Sheet title="Choose a task" focusFirstInput onClose={() => setPickingTask(false)} bodyClassName="px-3 pt-3">
          <ContextTaskPicker tasks={tasks} selectedTaskId={task?.id} onSelect={pickTask}
            overview={task ? <button type="button" className={DS.menu.item} onClick={() => pickTask(null)}>No task</button> : undefined} />
        </Sheet>
      )}
    </SettingsSection>
  );
}
