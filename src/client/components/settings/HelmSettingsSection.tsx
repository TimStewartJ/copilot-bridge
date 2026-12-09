// Settings › Helm: schedule, Bridges read, autonomy and model; its memory has its own page.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Play, FlaskConical } from "lucide-react";
import {
  createTrigger,
  deleteTrigger,
  fetchHelmTriggers,
  fetchMcpServers,
  fetchModelRoles,
  runTrigger,
  testTrigger,
  updateTrigger,
  type McpServer,
  type TriggerCheckFireOn,
  type TriggerCheckTestResult,
  type TriggerCreateInput,
  type TriggerView,
} from "../../api";
import { MODEL_TIER_INFO } from "../../../shared/model-roles";
import {
  HELM_MAX_SOURCE_TOOLS,
  type HelmPeer,
  type HelmSourceSelection,
  type HelmThinkerSettings,
} from "../../../shared/helm-thinker";
import { Badge, Button, Notice, Select, SettingList, SettingRow, Switch, TextArea, TextInput } from "../../design/primitives";
import { DS, cx } from "../../design/tokens";
import { useModelsQuery } from "../../hooks/queries/useModels";
import {
  fetchSourceTools,
  formatAgo,
  formatClock,
  patchThinkerSettings,
  useHelmBrief,
  useInvalidateHelm,
  type HelmSourceTool,
} from "../../helm/thinker-api";
import { SettingsSection } from "./SettingsSection";
import { settingsSectionAnchor } from "./settings-layout";

export function HelmSettingsSection() {
  const brief = useHelmBrief();
  const invalidate = useInvalidateHelm();
  const [error, setError] = useState("");
  const save = async (patch: Partial<HelmThinkerSettings>): Promise<boolean> => {
    setError("");
    try {
      await patchThinkerSettings(patch);
      await invalidate();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    }
  };
  return <SettingsSection id={settingsSectionAnchor("helm")} title="How Helm thinks"
    action={<Link to="/helm/memory" className="text-xs text-accent hover:underline">What Helm knows</Link>}>
    {error && <Notice tone="danger" title="Not saved" className="mb-3">{error}</Notice>}
    {brief.error && <Notice tone="warning" title="Helm's settings couldn't load">{brief.error instanceof Error ? brief.error.message : String(brief.error)}</Notice>}
    {brief.data
      ? <HelmSettingsForm settings={brief.data.settings} preview={brief.data.preview} nextRunAt={brief.data.nextRunAt} onSave={save} onRefresh={invalidate} />
      : !brief.error && <p role="status" className={DS.field.help}>Loading…</p>}
  </SettingsSection>;
}

function HelmSettingsForm({ settings, preview, nextRunAt, onSave, onRefresh }: {
  settings: HelmThinkerSettings;
  preview: boolean;
  nextRunAt: string | null;
  onSave: (patch: Partial<HelmThinkerSettings>) => Promise<boolean>;
  onRefresh: () => Promise<unknown>;
}) {
  const models = useModelsQuery({ enabled: true });
  const roles = useQuery({ queryKey: ["models", "roles"], queryFn: ({ signal }) => fetchModelRoles(signal) });
  const helm = roles.data?.roles.find((role) => role.role === "helm");
  const helmModelInfo = helm?.model ? models.data?.find((model) => model.id === helm.model) : undefined;
  const helmEffort = helm?.reasoningEffort && (helmModelInfo?.reasoningEffortLabels?.[helm.reasoningEffort] ?? helm.reasoningEffort);
  const helmModel = helm?.model
    ? [helmModelInfo?.name ?? helm.model, helmEffort && `${helmEffort} effort`, helm.tier && `${MODEL_TIER_INFO[helm.tier].label} tier`].filter(Boolean).join(" · ")
    : undefined;
  const [times, setTimes] = useState(settings.times.join(", "));
  const [label, setLabel] = useState(settings.label);
  const [peers, setPeers] = useState<HelmPeer[]>(settings.peers);
  useEffect(() => { setTimes(settings.times.join(", ")); setLabel(settings.label); setPeers(settings.peers); }, [settings]);
  return <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div><p className="text-[13px] text-text-primary">Think on a schedule</p><p className={DS.text.meta}>{preview ? "Off in staged previews" : settings.enabled && nextRunAt ? `Next look ${formatClock(nextRunAt)}` : "Only when asked"}</p></div>
        <Switch checked={settings.enabled} onChange={(event) => void onSave({ enabled: event.target.checked })} aria-label="Think on a schedule" />
      </div>
      <label className="block space-y-1"><span className="text-[13px] text-text-primary">Times</span>
        <div className="flex gap-2"><TextInput value={times} onChange={(event) => setTimes(event.target.value)} placeholder="08:00, 18:00" />
          <Button size="sm" onClick={() => void onSave({ times: times.split(/[,\s]+/).filter(Boolean) })}>Save</Button></div>
        <span className={DS.text.meta}>The last look on Sunday re-reads everything from scratch.</span>
      </label>
      <div className="space-y-1">
        <p className="text-[13px] text-text-primary">Model</p>
        <p className={DS.text.meta}>{helmModel ?? helm?.warning ?? "Loading…"}</p>
        <p className={DS.text.meta}>Change it in <Link to="/settings?group=models&section=models" className="text-accent hover:underline">Settings › Models</Link>.</p>
      </div>
      <label className="block space-y-1"><span className="text-[13px] text-text-primary">What Helm may do by itself</span>
        <Select value={settings.autonomy} onChange={(event) => void onSave({ autonomy: event.target.value as "propose" | "routine" })}>
          <option value="routine">Mark replies that need nothing from me as read (with undo)</option>
          <option value="propose">Nothing: only propose</option>
        </Select></label>
      <label className="block space-y-1"><span className="text-[13px] text-text-primary">This Bridge's name in briefs</span>
        <div className="flex gap-2"><TextInput value={label} onChange={(event) => setLabel(event.target.value)} />
          <Button size="sm" onClick={() => void onSave({ label })}>Save</Button></div></label>
      <div className="space-y-2">
        <p className="text-[13px] text-text-primary">Other Bridges Helm reads</p>
        <p className={DS.text.meta}>Helm changes nothing there unless you click.</p>
        {peers.map((peer, index) => <div key={index} className="grid gap-2 sm:grid-cols-[6rem_8rem_1fr_1fr_auto]">
          <TextInput value={peer.id} placeholder="id" onChange={(event) => setPeers(peers.map((item, i) => i === index ? { ...item, id: event.target.value } : item))} />
          <TextInput value={peer.label} placeholder="Name" onChange={(event) => setPeers(peers.map((item, i) => i === index ? { ...item, label: event.target.value } : item))} />
          <TextInput value={peer.apiUrl} placeholder="API URL" onChange={(event) => setPeers(peers.map((item, i) => i === index ? { ...item, apiUrl: event.target.value } : item))} />
          <TextInput value={peer.webUrl} placeholder="Web URL" onChange={(event) => setPeers(peers.map((item, i) => i === index ? { ...item, webUrl: event.target.value } : item))} />
          <Button size="sm" variant="ghost" onClick={() => setPeers(peers.filter((_, i) => i !== index))}>Remove</Button>
        </div>)}
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => setPeers([...peers, { id: "", label: "", apiUrl: "", webUrl: "" }])}><Plus size={13} />Add a Bridge</Button>
          <Button size="sm" onClick={() => void onSave({ peers })}>Save Bridges</Button>
        </div>
      </div>
      <HelmSources selected={settings.sources} onSave={(sources) => onSave({ sources })} />
      <HelmTriggersSection preview={preview} onRefreshBrief={onRefresh} />
  </div>;
}

/** Which tools of this Bridge's MCP servers Helm's looks may read, such as a mail reader. */
function HelmSources({ selected, onSave }: { selected: HelmSourceSelection[]; onSave: (sources: HelmSourceSelection[]) => Promise<boolean> }) {
  const servers = useQuery({ queryKey: ["mcp-servers"], queryFn: () => fetchMcpServers() });
  const local = (servers.data ?? []).filter((server) => server.config.type !== "http" && server.config.type !== "sse");
  const missing = selected.filter((source) => servers.data && !servers.data.some((server) => server.id === source.serverId));
  return <div className="space-y-2">
    <p className="text-[13px] text-text-primary">Sources Helm may read</p>
    <p className={DS.text.meta}>Only tools marked read-only can be chosen.</p>
    {servers.error && <Notice tone="warning" title="MCP servers couldn't load">{servers.error instanceof Error ? servers.error.message : String(servers.error)}</Notice>}
    {missing.length > 0 && <Notice tone="warning" title="A chosen server no longer exists">
      <Button size="sm" variant="ghost" onClick={() => void onSave(selected.filter((source) => !missing.includes(source)))}>Remove it from Helm's sources</Button>
    </Notice>}
    {servers.data && local.length === 0 && <p className={DS.text.meta}>No local MCP servers are set up. Add one under MCP servers.</p>}
    <SettingList>
      {local.map((server) => <SourceServerRow key={server.id} server={server} selected={selected.find((source) => source.serverId === server.id)}
        onSave={(tools) => onSave(withSourceTools(selected, server.id, tools))} />)}
    </SettingList>
  </div>;
}

/** The sources with one server's tools replaced, in the same order; no tools removes the server. */
function withSourceTools(selected: HelmSourceSelection[], serverId: string, tools: string[]): HelmSourceSelection[] {
  if (!selected.some((source) => source.serverId === serverId)) return tools.length ? [...selected, { serverId, tools }] : selected;
  return selected.flatMap((source) => source.serverId !== serverId ? [source] : tools.length ? [{ serverId, tools }] : []);
}

function SourceServerRow({ server, selected, onSave }: { server: McpServer; selected?: HelmSourceSelection; onSave: (tools: string[]) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [tools, setTools] = useState<HelmSourceTool[] | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<string[]>(selected?.tools ?? []);
  const [dirty, setDirty] = useState(false);
  const saved = (selected?.tools ?? []).join("\n");
  // A settings refetch restores this row's saved tools, but never over unsaved edits.
  useEffect(() => { if (!dirty) setDraft(saved ? saved.split("\n") : []); }, [saved, dirty]);
  const toggle = (name: string, on: boolean) => {
    setDirty(true);
    setDraft(on ? [...draft, name].slice(0, HELM_MAX_SOURCE_TOOLS) : draft.filter((item) => item !== name));
  };
  const save = async (next: string[]) => { await onSave(next); setDirty(false); };
  async function load() {
    setOpen(true); setLoading(true); setError("");
    try { setTools((await fetchSourceTools(server.id)).tools); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setLoading(false); }
  }
  const chosen = selected?.tools ?? [];
  const changed = draft.length !== chosen.length || draft.some((name) => !chosen.includes(name));
  // A chosen tool the server no longer offers stays listed, so it can be unticked.
  const rows: HelmSourceTool[] = tools ? [...tools, ...draft.filter((name) => !tools.some((tool) => tool.name === name)).map((name) => ({ name, readOnly: false, gone: true }))] : [];
  return <SettingRow label={server.name}
    hint={chosen.length ? `Helm reads: ${chosen.join(", ")}` : "Not read by Helm"}
    control={<div className="flex gap-1">
      {chosen.length > 0 && <Button size="sm" variant="ghost" onClick={() => void save([])}>Stop reading</Button>}
      <Button size="sm" variant="ghost" disabled={loading} onClick={() => (open ? setOpen(false) : void load())}>{open ? "Close" : "Choose tools"}</Button>
    </div>}>
    {open && <div className="space-y-2">
      {loading && <p role="status" className={DS.field.help}>Starting {server.name} to read its tools…</p>}
      {error && <Notice tone="warning" title={`${server.name} couldn't be read`}>{error}</Notice>}
      {tools && tools.length === 0 && <p className={DS.text.meta}>{server.name} offers no tools.</p>}
      {rows.length > 0 && <SettingList>
        {rows.map((tool) => <SettingRow key={tool.name} label={<span className={DS.text.literal}>{tool.name}</span>}
          hint={<>{tool.gone
            ? <Badge tone="warning" className="mr-1.5 align-[1px]">No longer offered</Badge>
            : !tool.readOnly && <Badge tone="warning" className="mr-1.5 align-[1px]">Not marked read-only</Badge>}{tool.description}</>}
          control={<Switch aria-label={`Let Helm use ${tool.name}`} disabled={!tool.readOnly && !draft.includes(tool.name)}
            checked={draft.includes(tool.name)} onChange={(event) => toggle(tool.name, event.target.checked)} />} />)}
      </SettingList>}
      {tools && <Button size="sm" disabled={!changed} onClick={() => void save(draft)}>Save</Button>}
    </div>}
  </SettingRow>;
}

/** Splits a command string into argv tokens respecting quotes and backslash escapes. */
function parseCommandArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        current += input[++i]!;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "\\" && i + 1 < input.length) {
      current += input[++i]!;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) { args.push(current); current = ""; }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

function formatCommandArgs(args: readonly string[]): string {
  return args.map((part) => (/[\s"'\\]/.test(part) ? `"${part.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : part)).join(" ");
}

interface HelmTriggerDraft {
  id?: string;
  name: string;
  prompt: string;
  timingKind: "every" | "cron";
  intervalMinutes: string;
  cron: string;
  checkEnabled: boolean;
  commandText: string;
  cwd: string;
  fireOn: TriggerCheckFireOn;
  decisionEnabled: boolean;
  decisionQuestion: string;
  decisionNotifyMessage: string;
}

const EMPTY_HELM_TRIGGER_DRAFT: HelmTriggerDraft = {
  name: "",
  prompt: "",
  timingKind: "every",
  intervalMinutes: "15",
  cron: "0 */2 * * *",
  checkEnabled: true,
  commandText: "",
  cwd: "",
  fireOn: "change",
  decisionEnabled: false,
  decisionQuestion: "",
  decisionNotifyMessage: "",
};

function draftFromTrigger(trigger: TriggerView): HelmTriggerDraft {
  return {
    id: trigger.id,
    name: trigger.name ?? "",
    prompt: trigger.prompt,
    timingKind: trigger.when.kind === "cron" ? "cron" : "every",
    intervalMinutes: trigger.when.kind === "every" ? String(Math.max(1, Math.round(trigger.when.seconds / 60))) : "15",
    cron: trigger.when.kind === "cron" ? trigger.when.cron : "0 */2 * * *",
    checkEnabled: Boolean(trigger.check),
    commandText: trigger.check ? formatCommandArgs(trigger.check.command) : "",
    cwd: trigger.check?.cwd ?? "",
    fireOn: trigger.check?.fireOn ?? "change",
    decisionEnabled: Boolean(trigger.decision),
    decisionQuestion: trigger.decision?.question ?? "",
    decisionNotifyMessage: trigger.decision?.notifyMessage ?? "",
  };
}

function HelmTriggersSection({ preview, onRefreshBrief }: {
  preview: boolean;
  onRefreshBrief: () => Promise<unknown>;
}) {
  const queryClient = useQueryClient();
  const triggersQuery = useQuery({
    queryKey: ["helm", "triggers"],
    queryFn: ({ signal }) => fetchHelmTriggers(signal),
    refetchInterval: 15_000,
  });
  const [editing, setEditing] = useState<HelmTriggerDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TriggerCheckTestResult>>({});
  const [actionError, setActionError] = useState("");

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["helm", "triggers"] });
  };

  const saveDraft = async () => {
    if (!editing) return;
    setActionError("");
    setSaving(true);
    try {
      const command = editing.checkEnabled ? parseCommandArgs(editing.commandText) : [];
      if (editing.checkEnabled && command.length === 0) throw new Error("Enter a check command or turn off Check.");
      const timing = editing.timingKind === "cron"
        ? { cron: editing.cron.trim() }
        : { intervalSeconds: Math.max(1, Number(editing.intervalMinutes) || 15) * 60 };
      const check = editing.checkEnabled
        ? { command, ...(editing.cwd.trim() ? { cwd: editing.cwd.trim() } : {}), timeoutSeconds: 60, fireOn: editing.fireOn }
        : null;
      const decision = editing.checkEnabled && editing.decisionEnabled
        ? { question: editing.decisionQuestion.trim(), notifyMessage: editing.decisionNotifyMessage.trim() }
        : null;
      if (decision && (!decision.question || !decision.notifyMessage)) {
        throw new Error("Decision model requires both a yes/no question and a notify message.");
      }
      if (editing.id) {
        const existing = triggers.find((item) => item.id === editing.id);
        const timingChanged = !existing
          || (editing.timingKind === "cron"
            ? existing.when.kind !== "cron" || existing.when.cron !== editing.cron.trim()
            : existing.when.kind !== "every" || existing.when.seconds !== (Math.max(1, Number(editing.intervalMinutes) || 15) * 60));
        const nextCheck = check && existing?.check
          ? {
              ...check,
              timeoutSeconds: existing.check.timeoutSeconds,
              ...(existing.check.fireOnFirstRun && check.fireOn === "change" ? { fireOnFirstRun: true } : {}),
            }
          : check;
        const checkChanged = !existing
          || Boolean(nextCheck) !== Boolean(existing.check)
          || (nextCheck && existing.check && (
            nextCheck.command.length !== existing.check.command.length
            || nextCheck.command.some((part, index) => part !== existing.check!.command[index])
            || (nextCheck.cwd ?? "") !== (existing.check.cwd ?? "")
            || nextCheck.fireOn !== existing.check.fireOn
          ));
        await updateTrigger(editing.id, {
          name: editing.name.trim(),
          prompt: editing.prompt.trim(),
          ...(timingChanged ? timing : {}),
          ...(checkChanged ? { check: nextCheck } : {}),
          decision,
        });
      } else {
        const input: TriggerCreateInput = {
          then: "helm",
          ...(editing.name.trim() ? { name: editing.name.trim() } : {}),
          prompt: editing.prompt.trim(),
          ...timing,
          ...(check ? { check } : {}),
          ...(decision ? { decision } : {}),
        };
        await createTrigger(input);
      }
      setEditing(null);
      await refresh();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (trigger: TriggerView, enabled: boolean) => {
    setActionError(""); setBusyId(trigger.id);
    try {
      await updateTrigger(trigger.id, { active: enabled });
      await refresh();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const runTest = async (id: string) => {
    setActionError(""); setBusyId(id);
    try {
      const result = await testTrigger(id);
      setTestResults((prev) => ({ ...prev, [id]: result }));
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const runNow = async (id: string) => {
    setActionError(""); setBusyId(id);
    try {
      await runTrigger(id);
      await Promise.all([refresh(), onRefreshBrief()]);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    setActionError(""); setBusyId(id);
    try {
      await deleteTrigger(id);
      if (editing?.id === id) setEditing(null);
      await refresh();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const triggers = triggersQuery.data?.triggers ?? [];
  const recentRuns = triggersQuery.data?.recentRuns ?? [];

  return <div className="space-y-2">
    <p className="text-[13px] text-text-primary">Helm triggers</p>
    <p className={DS.text.meta}>{preview ? "Test and Run execute real commands on this machine." : "Checks and optional decision models that wake Helm."}</p>
    {triggersQuery.error && <Notice tone="warning" title="Helm triggers couldn't load">{triggersQuery.error instanceof Error ? triggersQuery.error.message : String(triggersQuery.error)}</Notice>}
    {actionError && <Notice tone="warning" title="Trigger error">{actionError}</Notice>}
    {triggers.length > 0 && <SettingList>
      {triggers.map((trigger) => {
        const test = testResults[trigger.id];
        const lastRun = recentRuns.find((run) => run.triggerId === trigger.id);
        const busy = busyId === trigger.id;
        const isEditing = editing?.id === trigger.id;
        const active = trigger.status === "active" || trigger.status === "running";
        return <SettingRow key={trigger.id} label={trigger.name || trigger.id}
          hint={<>
            {trigger.lastCheck?.outcome && <Badge tone={trigger.lastCheck.outcome === "fired" || trigger.lastCheck.outcome === "changed" ? "info" : "neutral"} className="mr-1.5 align-[1px]">{trigger.lastCheck.outcome}</Badge>}
            {trigger.decision && <Badge tone="agent" className="mr-1.5 align-[1px]">Decision model</Badge>}
            <span>{trigger.whenLabel} · {trigger.runCount} runs · {trigger.fireCount} fired</span>
            {trigger.lastRunAt && <span> · {formatAgo(trigger.lastRunAt)}</span>}
            {trigger.lastCheck?.decision && <span> · route {trigger.lastCheck.decision.route}</span>}
            {lastRun && <span> · worker {lastRun.action}</span>}
            {trigger.lastError && <span className="block text-error">{trigger.lastError}</span>}
          </>}
          control={<div className="flex flex-wrap items-center gap-1">
            <Switch aria-label={`Enable ${trigger.name || trigger.id}`} disabled={busy || trigger.status === "running"} checked={active}
              onChange={(event) => void toggleActive(trigger, event.target.checked)} />
            {trigger.check && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runTest(trigger.id)}><FlaskConical size={13} />Test</Button>}
            {trigger.canRun && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runNow(trigger.id)}><Play size={13} />Run</Button>}
            <Button size="sm" variant="ghost" onClick={() => setEditing(isEditing ? null : draftFromTrigger(trigger))}>{isEditing ? "Close" : "Edit"}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void remove(trigger.id)}>Remove</Button>
          </div>}>
          {isEditing && editing && <HelmTriggerEditor draft={editing} saving={saving} onChange={setEditing} onSave={() => void saveDraft()} onCancel={() => setEditing(null)} />}
          {test && <div className={cx(DS.surface.inset, "mt-2 space-y-1 px-3 py-2")}>
            <p className={DS.text.meta}>Exit {test.exitCode} · {test.outcome} · {test.wouldFire ? "would fire" : "quiet"} · {test.durationMs} ms</p>
            {test.stdout && <pre className={cx(DS.text.literal, "max-h-32 overflow-auto whitespace-pre-wrap text-[12px]")}>{test.stdout}</pre>}
            {test.stderr && <pre className={cx(DS.text.literal, "max-h-24 overflow-auto whitespace-pre-wrap text-[12px] text-error")}>{test.stderr}</pre>}
          </div>}
        </SettingRow>;
      })}
    </SettingList>}
    {editing && !editing.id && <div className={cx(DS.surface.inset, "p-3")}>
      <HelmTriggerEditor draft={editing} saving={saving} onChange={setEditing} onSave={() => void saveDraft()} onCancel={() => setEditing(null)} />
    </div>}
    {(!editing || editing.id) && triggers.length < 12 && (
      <Button size="sm" variant="ghost" onClick={() => setEditing({ ...EMPTY_HELM_TRIGGER_DRAFT })}><Plus size={13} />Add Helm trigger</Button>
    )}
  </div>;
}

function HelmTriggerEditor({ draft, saving, onChange, onSave, onCancel }: {
  draft: HelmTriggerDraft;
  saving: boolean;
  onChange: (next: HelmTriggerDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const set = <K extends keyof HelmTriggerDraft>(key: K, value: HelmTriggerDraft[K]) => onChange({ ...draft, [key]: value });
  return <div className="space-y-2 pt-1">
    <div className="grid gap-2 sm:grid-cols-3">
      <TextInput value={draft.name} placeholder="Trigger name" onChange={(event) => set("name", event.target.value)} />
      <Select value={draft.timingKind} onChange={(event) => set("timingKind", event.target.value === "cron" ? "cron" : "every")}>
        <option value="every">Every N minutes</option>
        <option value="cron">Cron schedule</option>
      </Select>
      {draft.timingKind === "every"
        ? <TextInput type="number" min={1} value={draft.intervalMinutes} placeholder="Minutes" onChange={(event) => set("intervalMinutes", event.target.value)} />
        : <TextInput value={draft.cron} placeholder="0 */2 * * *" className={DS.text.literal} onChange={(event) => set("cron", event.target.value)} />}
    </div>
    <div className="flex items-center justify-between gap-2 pt-1">
      <span className="text-[13px] text-text-primary">Model-free check command</span>
      <Switch aria-label="Use check command" checked={draft.checkEnabled} onChange={(event) => set("checkEnabled", event.target.checked)} />
    </div>
    {draft.checkEnabled && <>
      <TextInput value={draft.commandText} placeholder="Command and arguments (no shell)" className={DS.text.literal}
        onChange={(event) => set("commandText", event.target.value)} />
      <div className="grid gap-2 sm:grid-cols-2">
        <TextInput value={draft.cwd} placeholder="Working directory (optional)" onChange={(event) => set("cwd", event.target.value)} />
        <Select value={draft.fireOn} onChange={(event) => set("fireOn", event.target.value as TriggerCheckFireOn)}>
          <option value="change">Fire on change</option>
          <option value="exit_code">Exit 0 quiet · 10 fire · 11 stop</option>
        </Select>
      </div>
    </>}
    {draft.checkEnabled && <>
      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="text-[13px] text-text-primary">Decision model</span>
        <Switch aria-label="Use decision model" checked={draft.decisionEnabled} onChange={(event) => set("decisionEnabled", event.target.checked)} />
      </div>
      {draft.decisionEnabled && <>
        <TextArea rows={2} value={draft.decisionQuestion} placeholder="Yes/no question answered from check stdout (yes wakes Helm)"
          onChange={(event) => set("decisionQuestion", event.target.value)} />
        <TextInput value={draft.decisionNotifyMessage} placeholder="Fixed note handed to Helm when the decision model answers yes"
          onChange={(event) => set("decisionNotifyMessage", event.target.value)} />
      </>}
    </>}
    <TextArea rows={3} value={draft.prompt} placeholder="Instructions for Helm when this trigger wakes it"
      onChange={(event) => set("prompt", event.target.value)} />
    <div className="flex gap-2">
      <Button size="sm" variant="primary" disabled={saving || !draft.prompt.trim()} onClick={onSave}>{draft.id ? "Save trigger" : "Create trigger"}</Button>
      <Button size="sm" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>
    </div>
  </div>;
}
