import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Monitor } from "lucide-react";
import type { AnnexUpdateState } from "../../../shared/annex";
import { API_BASE, getAnnex, getAnnexSession, inviteAnnex, updateAnnex } from "../../api";
import { Button, FormRow, Select } from "../../design/primitives";
import { DS, cx } from "../../design/tokens";
import { SettingsSection } from "./SettingsSection";
import { settingsSectionAnchor } from "./settings-layout";

const settings = "/settings?group=connections&section=annex";
const updateLabels: Record<AnnexUpdateState, string> = {
  updating: "Updating",
  current: "Up to date",
  legacy: "Legacy worker · Stop, reinstall once, then restart for automatic updates.",
  manual: "Manual updates",
  failed: "Update failed · Check the worker logs.",
  unavailable: "Couldn’t check for updates · Reconnect to retry.",
};
const disclosure = "Workers automatically install updates from their paired Bridge on startup and reconnect.";

function useDevices() {
  return useQuery({ queryKey: ["annex"], queryFn: getAnnex,
    refetchInterval: query => query.state.data?.port ? 4000 : false, staleTime: 0 });
}

export function AnnexChoice({ value, onChange }: { value: string; onChange(value: string): void }) {
  const status = useDevices();
  const available = status.data?.devices.filter(d => d.state !== "pending" && d.state !== "revoked") ?? [];
  if (!value && !available.length) return null;
  return <div className="mb-4 space-y-2">
    <FormRow label="Run chat on" htmlFor="annex-target">
      <Select id="annex-target" value={value} onChange={e => onChange(e.target.value)}>
        <option value="">This Bridge</option>
        <option value="auto" disabled={!available.some(d => d.state === "ready")}>Any ready worker</option>
        {value && value !== "auto" && !available.some(d => d.id === value) &&
          <option value={value} disabled>Worker unavailable</option>}
        {available.map(d => <option value={d.id} key={d.id} disabled={d.state !== "ready"}>
          {d.name}{d.state === "ready" ? "" : ` (${d.update === "updating" ? updateLabels.updating : d.state})`}
        </option>)}
      </Select>
    </FormRow>
    {value && <p className={DS.field.help}>Shell and files use the worker. Task folders aren’t copied.</p>}
    {status.error && <p role="alert" className={DS.field.help}>Check <Link to={settings}>Annex devices</Link> before sending.</p>}
  </div>;
}

export function AnnexLocation({ id }: { id: string }) {
  const { data, error } = useQuery({ queryKey: ["annex", id], queryFn: () => getAnnexSession(id), refetchInterval: 3000 });
  const state = error ? "Status unknown" : data?.update === "updating" ? updateLabels.updating
    : data?.state === "offline" ? "Offline · status unknown"
    : data?.state === "ready" || data?.state === "full" ? "Connected" : data?.state;
  return <div className={cx(DS.text.meta, "flex min-w-0 shrink-0 items-center justify-center gap-2 px-3 py-2")}>
    <Monitor size={14} aria-hidden className="shrink-0" />
    <Link to={settings} className={cx(DS.focus, "truncate text-text-secondary hover:underline")} title="Tools and files stay on this worker">
      {data ? `Worker: ${data.name}` : "Annex worker"}
    </Link>
    <span role="status" className="shrink-0 capitalize">{state}</span>
  </div>;
}

export function AnnexDevices() {
  const query = useDevices();
  const [confirm, setConfirm] = useState<string>();
  const [os, setOs] = useState("Windows");
  const installer = os === "Windows" ? "install-annex.ps1" : "install-annex.sh";
  const install = os === "Windows" ? ".\\install-annex.ps1" : "bash install-annex.sh";
  const worker = os === "Windows" ? '& "$HOME\\.bridge-annex\\annex.ps1"' : "~/.bridge-annex/annex";
  const pairing = useMutation({ mutationFn: inviteAnnex, onSuccess: () => query.refetch() });
  const update = useMutation({ mutationFn: ({ id, action }: { id: string; action: "approve" | "revoke" }) => updateAnnex(id, action),
    onSuccess: () => { pairing.reset(); setConfirm(undefined); return query.refetch(); } });
  const devices = query.data?.devices.filter(d => d.state !== "revoked") ?? [];
  const error = query.error ?? pairing.error ?? update.error;
  return <SettingsSection id={settingsSectionAnchor("annex")} title="Annex devices" count={devices.length}
    action={<Button variant="secondary" busy={pairing.isPending} onClick={() => pairing.mutate()}>Pair worker</Button>}>
    {error && <p role="alert" className="text-sm text-error">{error.message}</p>}
    {query.data && !devices.length && <p className={DS.field.help}>No paired devices</p>}
    {devices.map(d => <div key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
      <Monitor size={16} className="text-text-faint" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-text-primary" title={d.name}>{d.name}</p>
        {d.capacity && <p className={DS.text.meta}>
          {d.platform === "win32" ? "Windows" : "Linux"} · {d.active} active · {d.capacity.used}/{d.capacity.limit} contexts{d.state === "full" && " · Full"}
        </p>}
        <p role="status" aria-label={d.name} className={DS.text.meta}>
          {d.state === "pending" ? `Match code: ${d.id.slice(0, 8)}`
            : d.update ? updateLabels[d.update] : d.state === "offline" ? "Offline" : null}
        </p>
      </div>
      {d.state === "pending" && <div className={cx(DS.field.help, "w-full")}>
        <p>Bridge can run commands and access files as the worker’s user.</p>
        <p>{disclosure}</p>
        <p>Workers can access Bridge tasks and Docs. Pair trusted devices only.</p>
      </div>}
      {confirm === d.id ? <div className="w-full">
        <p className={DS.field.help}>Existing chats become read-only. Running work may be interrupted.</p>
        <Button busy={update.isPending && update.variables.id === d.id} disabled={update.isPending} onClick={() => update.mutate({ id: d.id, action: "revoke" })}>Confirm revoke</Button>
        <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
      </div> : <>
        {d.state === "pending" && <Button variant="secondary" busy={update.isPending && update.variables.id === d.id} disabled={update.isPending}
          onClick={() => update.mutate({ id: d.id, action: "approve" })}>Approve execution</Button>}
        <Button onClick={() => setConfirm(d.id)}>{d.state === "pending" ? "Reject" : "Revoke"}</Button>
      </>}
    </div>)}
    <details className="mt-2" open={pairing.data ? true : undefined}>
      <summary className={cx(DS.focus, "cursor-pointer text-sm text-text-secondary")}>Install a worker</summary>
      <div className={cx(DS.field.help, "mt-2 space-y-2")}>
        {!devices.some(d => d.state === "pending") && <p>{disclosure}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Select aria-label="Worker operating system" className="max-w-40" value={os} onChange={event => setOs(event.target.value)}>
            <option>Windows</option><option>Linux</option>
          </Select>
          <a className={cx(DS.focus, "underline")} href={`${API_BASE}/api/annex/${installer}`} download>Download installer</a>
        </div>
        <p>Already paired? Stop the worker, run the fresh installer, then restart.</p>
        <p>Run on the worker under a dedicated account. Includes Node.js.</p>
        <pre className={cx(DS.text.literal, "whitespace-pre-wrap break-words")}>{install}</pre>
        <p>New workers only:</p>
        <pre className={cx(DS.text.literal, "whitespace-pre-wrap break-words")}>{worker} login</pre>
        {query.data?.port ? <p>Proxy only <code>127.0.0.1:{query.data.port}</code> over private HTTPS with WebSockets.</p>
          : <p>Choose Pair worker to get the port and code.</p>}
        <p>Use your proxy address. Match the short ID before approval.</p>
        <pre className={cx(DS.text.literal, "whitespace-pre-wrap break-words")}>{`${worker} pair https://worker-endpoint.example "Build PC"\n${worker} start`}</pre>
        <p>For automatic startup instead: <code>{install} startup</code></p>
        {pairing.data && <div>
          <span>Single-use code · expires {new Date(pairing.data.expires).toLocaleTimeString()}</span>
          <p className={cx(DS.text.literal, "select-all break-all")}>{pairing.data.code}</p>
        </div>}
      </div>
    </details>
  </SettingsSection>;
}
