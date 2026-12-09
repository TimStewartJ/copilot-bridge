// Settings › Helm: schedule, Bridges read, autonomy and model; its memory has its own page.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Plus, Play, FlaskConical } from "lucide-react";
import { fetchMcpServers, fetchModelRoles, type McpServer } from "../../api";
import { MODEL_TIER_INFO } from "../../../shared/model-roles";
import {
  HELM_MAX_SOURCE_TOOLS,
  HELM_MAX_WATCHERS,
  type HelmPeer,
  type HelmSourceSelection,
  type HelmThinkerSettings,
  type HelmWatcher,
  type HelmWatcherFireOn,
  type HelmWatcherStatus,
  type HelmWatcherTestResult,
} from "../../../shared/helm-thinker";
import { Badge, Button, Notice, Select, SettingList, SettingRow, Switch, TextInput } from "../../design/primitives";
import { DS, cx } from "../../design/tokens";
import { useModelsQuery } from "../../hooks/queries/useModels";
import {
  fetchSourceTools,
  fireHelmWatcher,
  formatAgo,
  formatClock,
  patchThinkerSettings,
  testHelmWatcher,
  useHelmBrief,
  useInvalidateHelm,
  type HelmSourceTool,
} from "../../helm/thinker-api";
import { SettingsSection } from "./SettingsSection";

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
  return <SettingsSection title="How Helm thinks"
    action={<Link to="/helm/memory" className="text-xs text-accent hover:underline">What Helm knows</Link>}>
    {error && <Notice tone="danger" title="Not saved" className="mb-3">{error}</Notice>}
    {brief.error && <Notice tone="warning" title="Helm's settings couldn't load">{brief.error instanceof Error ? brief.error.message : String(brief.error)}</Notice>}
    {brief.data
      ? <HelmSettingsForm settings={brief.data.settings} preview={brief.data.preview} nextRunAt={brief.data.nextRunAt} watcherStates={brief.data.watcherStates ?? {}} onSave={save} onRefresh={invalidate} />
      : !brief.error && <p role="status" className={DS.field.help}>Loading…</p>}
  </SettingsSection>;
}

function HelmSettingsForm({ settings, preview, nextRunAt, watcherStates, onSave, onRefresh }: {
  settings: HelmThinkerSettings;
  preview: boolean;
  nextRunAt: string | null;
  watcherStates: Record<string, HelmWatcherStatus>;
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
        <p className={DS.text.meta}>Change it in <Link to="/settings?group=chat" className="text-accent hover:underline">Settings › Models</Link>.</p>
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
      <HelmWatchers watchers={settings.watchers ?? []} states={watcherStates} preview={preview} onSave={(watchers) => onSave({ watchers })} onRefresh={onRefresh} />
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

interface WatcherDraft {
  key: string;
  id: string;
  name: string;
  enabled: boolean;
  commandText: string;
  cwd: string;
  intervalMinutes: string;
  fireOn: HelmWatcherFireOn;
  prompt: string;
}

function toDraft(watcher: HelmWatcher, index: number): WatcherDraft {
  return {
    key: `saved-${index}-${watcher.id}`,
    id: watcher.id,
    name: watcher.name,
    enabled: watcher.enabled,
    commandText: formatCommandArgs(watcher.command),
    cwd: watcher.cwd ?? "",
    intervalMinutes: String(watcher.intervalMinutes),
    fireOn: watcher.fireOn,
    prompt: watcher.prompt ?? "",
  };
}

function fromDraft(draft: WatcherDraft): HelmWatcher {
  return {
    id: draft.id.trim().toLowerCase(),
    name: draft.name.trim(),
    enabled: draft.enabled,
    command: parseCommandArgs(draft.commandText),
    ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
    intervalMinutes: Number(draft.intervalMinutes) || 15,
    fireOn: draft.fireOn,
    ...(draft.prompt.trim() ? { prompt: draft.prompt.trim() } : {}),
  };
}

function HelmWatchers({ watchers, states, preview, onSave, onRefresh }: {
  watchers: HelmWatcher[];
  states: Record<string, HelmWatcherStatus>;
  preview: boolean;
  onSave: (watchers: HelmWatcher[]) => Promise<boolean>;
  onRefresh: () => Promise<unknown>;
}) {
  const [drafts, setDrafts] = useState<WatcherDraft[]>(() => watchers.map(toDraft));
  const [dirty, setDirty] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [firingId, setFiringId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, HelmWatcherTestResult>>({});
  const [actionError, setActionError] = useState("");
  const savedKey = JSON.stringify(watchers);
  useEffect(() => { if (!dirty) setDrafts(watchers.map(toDraft)); }, [savedKey, dirty]);

  const savedIds = new Set(watchers.map((watcher) => watcher.id));
  const updateDraft = (index: number, patch: Partial<WatcherDraft>) => {
    setDirty(true);
    setDrafts((list) => list.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };
  const addWatcher = () => {
    const suffix = Date.now().toString(36).slice(-5);
    const id = `watcher-${suffix}`;
    const key = `new-${suffix}-${Math.random().toString(36).slice(2, 6)}`;
    setDirty(true);
    setDrafts((list) => [...list, {
      key, id, name: "", enabled: true, commandText: "", cwd: "", intervalMinutes: "15", fireOn: "change", prompt: "",
    }]);
    setEditingKey(key);
  };
  const removeWatcher = (index: number) => {
    setDirty(true);
    setDrafts((list) => list.filter((_, i) => i !== index));
  };
  const saveAll = async () => {
    setActionError("");
    if (await onSave(drafts.map(fromDraft))) setDirty(false);
  };
  const runTest = async (id: string) => {
    setActionError(""); setTestingId(id);
    try {
      const result = await testHelmWatcher(id);
      setTestResults((prev) => ({ ...prev, [id]: result }));
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTestingId(null);
    }
  };
  const runFire = async (id: string) => {
    setActionError(""); setFiringId(id);
    try {
      await fireHelmWatcher(id);
      await onRefresh();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setFiringId(null);
    }
  };

  return <div className="space-y-2">
    <p className="text-[13px] text-text-primary">Event watchers</p>
    <p className={DS.text.meta}>{preview ? "Test and Fire run the real command on this machine." : "Model-free checks that wake Helm when something changes."}</p>
    {actionError && <Notice tone="warning" title="Watcher error">{actionError}</Notice>}
    {drafts.length > 0 && <SettingList>
      {drafts.map((draft, index) => {
        const status = states[draft.id];
        const test = testResults[draft.id];
        const isSaved = savedIds.has(draft.id) && !dirty;
        const open = editingKey === draft.key;
        return <SettingRow key={draft.key} label={draft.name || draft.id}
          hint={<>
            {status?.lastOutcome && <Badge tone={status.lastOutcome === "error" ? "danger" : status.lastOutcome === "fired" || status.lastOutcome === "changed" ? "info" : "neutral"} className="mr-1.5 align-[1px]">{status.lastOutcome}</Badge>}
            <span>Every {draft.intervalMinutes} min · {draft.fireOn}</span>
            {status?.lastCheckedAt && <span> · {formatAgo(status.lastCheckedAt)}</span>}
            {status?.lastError && <span className="block text-error">{status.lastError}</span>}
          </>}
          control={<div className="flex flex-wrap items-center gap-1">
            <Switch aria-label={`Enable ${draft.name || draft.id}`} checked={draft.enabled}
              onChange={(event) => updateDraft(index, { enabled: event.target.checked })} />
            {isSaved && <>
              <Button size="sm" variant="ghost" disabled={testingId === draft.id} onClick={() => void runTest(draft.id)}><FlaskConical size={13} />Test</Button>
              <Button size="sm" variant="ghost" disabled={firingId === draft.id} onClick={() => void runFire(draft.id)}><Play size={13} />Fire</Button>
            </>}
            <Button size="sm" variant="ghost" onClick={() => setEditingKey(open ? null : draft.key)}>{open ? "Close" : "Edit"}</Button>
            <Button size="sm" variant="ghost" onClick={() => removeWatcher(index)}>Remove</Button>
          </div>}>
          {open && <div className="space-y-2 pt-1">
            <div className="grid gap-2 sm:grid-cols-2">
              <TextInput value={draft.name} placeholder="Watcher name" onChange={(event) => updateDraft(index, { name: event.target.value })} />
              <TextInput value={draft.id} placeholder="id (letters, digits, dashes)" onChange={(event) => updateDraft(index, { id: event.target.value })} />
            </div>
            <TextInput value={draft.commandText} placeholder="Command and arguments (no shell)" className={DS.text.literal}
              onChange={(event) => updateDraft(index, { commandText: event.target.value })} />
            <div className="grid gap-2 sm:grid-cols-3">
              <TextInput value={draft.cwd} placeholder="Working directory (optional)" onChange={(event) => updateDraft(index, { cwd: event.target.value })} />
              <TextInput value={draft.intervalMinutes} placeholder="Minutes" onChange={(event) => updateDraft(index, { intervalMinutes: event.target.value })} />
              <Select value={draft.fireOn} onChange={(event) => updateDraft(index, { fireOn: event.target.value as HelmWatcherFireOn })}>
                <option value="change">Fire on change</option>
                <option value="exit_code">Exit 0 quiet · 10 fire · 11 stop</option>
              </Select>
            </div>
            <TextInput value={draft.prompt} placeholder="Hint for Helm (optional)" onChange={(event) => updateDraft(index, { prompt: event.target.value })} />
          </div>}
          {test && <div className={cx(DS.surface.inset, "mt-2 space-y-1 px-3 py-2")}>
            <p className={DS.text.meta}>Exit {test.exitCode} · {test.outcome} · {test.wouldFire ? "would fire" : "quiet"} · {test.durationMs} ms</p>
            {test.stdout && <pre className={cx(DS.text.literal, "max-h-32 overflow-auto whitespace-pre-wrap text-[12px]")}>{test.stdout}</pre>}
            {test.stderr && <pre className={cx(DS.text.literal, "max-h-24 overflow-auto whitespace-pre-wrap text-[12px] text-error")}>{test.stderr}</pre>}
          </div>}
        </SettingRow>;
      })}
    </SettingList>}
    <div className="flex gap-2">
      {drafts.length < HELM_MAX_WATCHERS && <Button size="sm" variant="ghost" onClick={addWatcher}><Plus size={13} />Add watcher</Button>}
      {(dirty || drafts.length > 0) && <Button size="sm" disabled={!dirty} onClick={() => void saveAll()}>Save watchers</Button>}
    </div>
  </div>;
}
