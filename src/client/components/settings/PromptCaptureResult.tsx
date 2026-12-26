import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, Copy, Download, Info } from "lucide-react";
import type { PromptCapture, PromptOrigin, PromptOverrideKey, PromptPart, PromptTool } from "../../../shared/prompt-inspector.js";
import {
  Badge, Button, DisclosureRow, EmptyHint, Field, FieldList, MetaLine, Notice, Section, SegmentedControl, Select, TextInput,
} from "../../design/primitives";
import { DS, cx } from "../../design/tokens";
import { writeClipboardText } from "../../lib/clipboard";
import { PromptEditView, type PromptEditProps } from "./PromptEditView";
import { ExactText, TOUCH_ROW } from "./PromptText";
import { FORMAT_LABEL, ORIGIN_LABEL, formatChars, matchesText, partText } from "./prompt-inspector-model";

type ResultView = "sections" | "messages" | "tools" | "raw" | "edit";

/** Messages up to this length start open. */
const SHORT_MESSAGE_CHARS = 2_000;

function SearchField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <TextInput type="search" aria-label={label} placeholder={label} value={value} onChange={(event) => onChange(event.target.value)} />;
}

function PartDetail({ part, text, onEdit }: { part: PromptPart; text: string; onEdit: (key: PromptOverrideKey) => void }) {
  const { overrideKey } = part;
  const [version, setVersion] = useState<"sent" | "original">("sent");
  const showOriginal = version === "original" && part.original !== undefined;
  return (
    <div className="space-y-2 py-1">
      {((part.source && part.origin !== "settings") || part.reason) && (
        <FieldList>
          {part.source && part.origin !== "settings" && <Field label="Source">{part.source}</Field>}
          {part.reason && <Field label="Why">{part.reason}</Field>}
        </FieldList>
      )}
      {(part.original !== undefined || overrideKey) && (
        <div className="flex flex-wrap items-center gap-2">
          {part.original !== undefined && (
            <SegmentedControl
              ariaLabel={`Version of ${part.title}`}
              size="sm"
              value={version}
              onChange={setVersion}
              options={[{ value: "sent", label: "Sent" }, { value: "original", label: "CLI original" }]}
            />
          )}
          {overrideKey && <Button size="sm" onClick={() => onEdit(overrideKey)}>Edit<span className="sr-only"> {part.title}</span></Button>}
        </div>
      )}
      <ExactText label={`${part.title} text`} text={showOriginal ? part.original ?? "" : text} />
    </div>
  );
}

const SectionsView = memo(function SectionsView({ capture, onEdit }: {
  capture: PromptCapture;
  onEdit: (key: PromptOverrideKey) => void;
}) {
  const [origin, setOrigin] = useState<PromptOrigin | "all">("all");
  const [search, setSearch] = useState("");
  const query = useDeferredValue(search);
  const parts = useMemo(
    () => capture.parts.map((part) => ({ part, text: partText(capture.systemPrompt, part) })),
    [capture],
  );
  const origins = useMemo(() => [...new Set(capture.parts.map((part) => part.origin))], [capture]);
  // A new capture may not have the origin chosen for the last one.
  const activeOrigin = origin !== "all" && origins.includes(origin) ? origin : "all";
  const shown = useMemo(
    () => parts.filter(({ part, text }) => (activeOrigin === "all" || part.origin === activeOrigin) && matchesText(query, part.title, text)),
    [activeOrigin, parts, query],
  );
  return (
    <div className="space-y-2">
      <div className="grid gap-2 @[30rem]/settings-content:grid-cols-[12rem_minmax(0,1fr)]">
        <Select aria-label="Origin" value={activeOrigin}
          onChange={(event) => setOrigin(origins.find((candidate) => candidate === event.target.value) ?? "all")}>
          <option value="all">All origins</option>
          {origins.map((value) => <option key={value} value={value}>{ORIGIN_LABEL[value]}</option>)}
        </Select>
        <SearchField label="Search sections" value={search} onChange={setSearch} />
      </div>
      <p role="status" className={DS.usage.meta}>{shown.length} of {parts.length} sections</p>
      <div className={DS.surface.divided}>
        {shown.map(({ part, text }) => (
          <DisclosureRow
            key={`${part.start}-${part.end}`}
            className={cx("py-1", TOUCH_ROW)}
            label={part.title}
            title={part.title}
            detail={part.origin === "settings" ? undefined : part.source}
            meta={<>{part.customized && <Badge>Custom</Badge>}<Badge>{ORIGIN_LABEL[part.origin]}</Badge>{formatChars(text.length)}</>}
          >
            <PartDetail part={part} text={text} onEdit={onEdit} />
          </DisclosureRow>
        ))}
      </div>
    </div>
  );
});

function MessagesView({ capture }: { capture: PromptCapture }) {
  if (capture.messages.length === 0) return <EmptyHint>No messages.</EmptyHint>;
  return (
    <div className={DS.surface.divided}>
      {capture.messages.map((message, index) => (
        <DisclosureRow key={index} className={cx("py-1", TOUCH_ROW)} label={message.role} meta={formatChars(message.text.length)}
          defaultExpanded={message.text.length <= SHORT_MESSAGE_CHARS}>
          <ExactText label={`${message.role} message ${index + 1}`} text={message.text} />
        </DisclosureRow>
      ))}
    </div>
  );
}

function ToolRow({ tool }: { tool: PromptTool }) {
  return (
    <DisclosureRow className={cx("py-1", TOUCH_ROW)} label={<span className="font-mono text-[12px]">{tool.name}</span>} title={tool.name}
      detail={tool.description} meta={<Badge>{ORIGIN_LABEL[tool.origin]}</Badge>}>
      <div className="space-y-2 py-1">
        <FieldList>
          {tool.server && <Field label="MCP server">{tool.server}</Field>}
          <Field label="Description" empty="None"><span className="whitespace-pre-wrap">{tool.description}</span></Field>
        </FieldList>
        <ExactText label={`${tool.name} definition`} text={tool.definition} />
      </div>
    </DisclosureRow>
  );
}

function ToolsView({ capture }: { capture: PromptCapture }) {
  const [search, setSearch] = useState("");
  const query = useDeferredValue(search);
  const tools = useMemo(
    () => capture.tools.filter((tool) => matchesText(query, tool.name, tool.description, tool.server, ORIGIN_LABEL[tool.origin])),
    [capture, query],
  );
  const sent = tools.filter((tool) => !tool.deferred);
  const deferred = tools.filter((tool) => tool.deferred);
  const deferredNames = useMemo(() => {
    const described = new Set(capture.tools.map((tool) => tool.name));
    return capture.deferredTools.filter((name) => !described.has(name) && matchesText(query, name));
  }, [capture, query]);
  const rows = (list: readonly PromptTool[]) => (
    <div className={DS.surface.divided}>{list.map((tool, index) => <ToolRow key={`${tool.name}-${index}`} tool={tool} />)}</div>
  );
  return (
    <div className="space-y-4">
      <SearchField label="Search tools" value={search} onChange={setSearch} />
      <Section label="Loaded tools" count={sent.length}>
        {sent.length === 0 ? <EmptyHint>No tools found.</EmptyHint> : rows(sent)}
      </Section>
      {capture.deferredTools.length > 0 && (
        <Section label="Deferred tools" count={deferred.length + deferredNames.length}>
          <p className={cx(DS.field.help, "mb-2")}>The agent can find these by searching.</p>
          {deferred.length > 0 && rows(deferred)}
          <ul className="space-y-1">
            {deferredNames.map((name) => <li key={name} className={cx(DS.text.literal, "[overflow-wrap:anywhere]")}>{name}</li>)}
          </ul>
        </Section>
      )}
    </div>
  );
}

function downloadText(text: string, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Some browsers read the URL after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function RawText({ label, text, filename, type }: { label: string; text: string; filename: string; type: string }) {
  const [copy, setCopy] = useState<"Copy" | "Copied" | "Copy failed">("Copy");
  useEffect(() => {
    if (copy === "Copy") return;
    const timer = setTimeout(() => setCopy("Copy"), 2_000);
    return () => clearTimeout(timer);
  }, [copy]);
  const target: ReactNode = <span className="sr-only"> {label}</span>;
  return (
    <Section label={label} action={(
      <div className="flex gap-1">
        <Button size="sm" variant="ghost" icon={<Copy size={13} aria-hidden="true" />}
          onClick={() => writeClipboardText(text).then(() => setCopy("Copied"), () => setCopy("Copy failed"))}>
          <span aria-live="polite">{copy}</span>{target}
        </Button>
        <Button size="sm" variant="ghost" icon={<Download size={13} aria-hidden="true" />} onClick={() => downloadText(text, filename, type)}>
          <span>Download</span>{target}
        </Button>
      </div>
    )}>
      <DisclosureRow className={TOUCH_ROW} label={<>Text<span className="sr-only"> of {label}</span></>} meta={formatChars(text.length)}>
        <ExactText label={label} text={text} />
      </DisclosureRow>
    </Section>
  );
}

/** One captured prompt, in five views; memoized because it can hold hundreds of kilobytes. */
export const PromptCaptureResult = memo(function PromptCaptureResult({ capture, ...edit }: {
  capture: PromptCapture;
} & Pick<PromptEditProps, "overrides" | "onShowPrompt" | "showPromptDisabled">) {
  const [view, setView] = useState<ResultView>("sections");
  const [openEdits, setOpenEdits] = useState<PromptEditProps["open"]>({});
  const [focusKey, setFocusKey] = useState<PromptOverrideKey | null>(null);
  const setEditOpen = useCallback((key: PromptOverrideKey, open: boolean) => setOpenEdits((current) => ({ ...current, [key]: open })), []);
  const clearFocus = useCallback(() => setFocusKey(null), []);
  const openEdit = useCallback((key: PromptOverrideKey) => {
    setEditOpen(key, true);
    setFocusKey(key);
    setView("edit");
  }, [setEditOpen]);
  const failedServers = capture.mcpServers.filter((server) => server.status === "failed").map((server) => server.name);
  return (
    <div className="min-w-0 space-y-3">
      <MetaLine items={[capture.model, FORMAT_LABEL[capture.wireFormat], `Captured ${new Date(capture.capturedAt).toLocaleString()}`]} />
      {failedServers.length > 0 && (
        <Notice tone="warning" icon={<AlertTriangle size={14} aria-hidden="true" />} title="MCP servers that didn't connect">
          {failedServers.join(", ")}
        </Notice>
      )}
      {capture.limitations.length > 0 && (
        <Notice icon={<Info size={14} aria-hidden="true" />} title="Differences from a real chat">
          <ul className="list-disc space-y-0.5 pl-4">
            {capture.limitations.map((limitation, index) => <li key={index}>{limitation}</li>)}
          </ul>
        </Notice>
      )}
      <SegmentedControl
        ariaLabel="Prompt view"
        fullWidth
        value={view}
        onChange={setView}
        options={[
          { value: "sections", label: "Sections" },
          { value: "messages", label: "Messages" },
          { value: "tools", label: "Tools" },
          { value: "raw", label: "Raw" },
          { value: "edit", label: "Edit" },
        ]}
      />
      {view === "sections" && <SectionsView capture={capture} onEdit={openEdit} />}
      {view === "messages" && <MessagesView capture={capture} />}
      {view === "tools" && <ToolsView capture={capture} />}
      {view === "edit" && (
        <PromptEditView capture={capture} {...edit} open={openEdits} onOpenChange={setEditOpen} focusKey={focusKey} onFocused={clearFocus} />
      )}
      {view === "raw" && (
        <div className="space-y-3">
          <RawText label="Request body" text={capture.rawBody} filename="prompt-request.json" type="application/json" />
          <RawText label="System prompt" text={capture.systemPrompt} filename="system-prompt.txt" type="text/plain" />
        </div>
      )}
    </div>
  );
});
