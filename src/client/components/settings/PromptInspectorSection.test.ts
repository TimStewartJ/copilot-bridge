import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer, Task } from "../../api";
import type { PromptCapture, PromptCaptureRequest, PromptOverrides } from "../../../shared/prompt-inspector.js";
import { installSelectAwareDomShim } from "../../test-dom-shim";
import {
  createReactDomHarness,
  findAllByTag,
  getReactProps,
  waitUntilAct,
  type ReactDomHarness,
} from "../../test-react-harness";
import { buildCaptureRequest, mergeKnownTools, type PromptChoices } from "./prompt-inspector-model";

const apiMocks = vi.hoisted(() => ({
  fetchMcpServers: vi.fn(),
  fetchTagMcpServers: vi.fn(),
  fetchTasks: vi.fn(),
  fetchModels: vi.fn(),
  fetchModelRoles: vi.fn(),
  fetchSettings: vi.fn(),
}));

vi.mock("../../api", async (importOriginal) => ({ ...await importOriginal<typeof import("../../api")>(), ...apiMocks }));

const { PromptInspectorSection } = await import("./PromptInspectorSection");
const { taskTagIds } = await import("../../hooks/queries/useDefaultMcpServers");

const servers = [
  { id: "always", name: "Notes", enabledByDefault: true, enabledForHelm: false },
  { id: "helm-only", name: "Weather", enabledByDefault: false, enabledForHelm: true },
] as McpServer[];

const systemPrompt = "  # Rules\n<b>Be exact.</b>\n\nTone: plain.\n";
const split = systemPrompt.indexOf("Tone");

const capture: PromptCapture = {
  capturedAt: "2026-01-02T03:04:05.000Z",
  model: "example-model",
  wireFormat: "responses",
  systemPrompt,
  parts: [
    { start: 0, end: split, title: "Base rules", origin: "bridge", overrideKey: "section:invented", source: "rules.md", reason: "Every chat", original: "CLI\n  rules" },
    { start: split, end: systemPrompt.length, title: "Response style", origin: "settings" },
  ],
  messages: [{ role: "user", text: "Hello" }],
  tools: [
    { name: "read_file", description: "Reads a file", origin: "cli", definition: "{\"name\":\"read_file\"}" },
    { name: "run_command", description: "Runs a command", origin: "cli", definition: "{\"name\":\"run_command\"}" },
  ],
  deferredTools: [],
  mcpServers: [],
  rawBody: "{\"model\":\"example-model\"}",
  limitations: [],
  customizable: [
    { key: "section:invented", title: "Invented section", description: "Made up", defaultText: "Default words", cliText: "CLI words" },
    { key: "piece:extra", title: "Extra piece", section: "section:invented", defaultText: "Piece words" },
    { key: "piece:linked", title: "Linked piece", defaultText: "Linked words", editedIn: "Settings › Example" },
  ],
  absentOverrides: ["piece:elsewhere"],
};

const choices: PromptChoices = { chatType: "task", taskId: null, model: "", serverSwitches: {}, disabledTools: [] };

describe("prompt inspector choices", () => {
  it.each<[string, Partial<PromptChoices>, string[], PromptCaptureRequest]>([
    ["leaves defaults to the server", {}, ["always"], { chatType: "task" }],
    ["drops a switch set back to its default", { serverSwitches: { always: true } }, ["always"], { chatType: "task" }],
    [
      "sends every server that is on once one changed",
      { taskId: "t1", model: "m1", serverSwitches: { "helm-only": true }, disabledTools: ["b", "a"] },
      ["always"],
      { chatType: "task", taskId: "t1", model: "m1", mcpServerIds: ["always", "helm-only"], disabledTools: ["a", "b"] },
    ],
    [
      "sends an empty list when every server is off, and a task for Helm too",
      { chatType: "helm", taskId: "t1", serverSwitches: { always: false } },
      ["always"],
      { chatType: "helm", taskId: "t1", mcpServerIds: [] },
    ],
  ])("%s", (_name, changes, defaultIds, expected) => {
    expect(buildCaptureRequest({ ...choices, ...changes }, servers, defaultIds)).toEqual(expected);
  });

  it("keeps only the switched-off tools a new capture lacks", () => {
    const known = [{ name: "gone" }, { name: "off" }];
    expect(mergeKnownTools(known, { tools: [], deferredTools: ["later"] }, ["off"]).map((tool) => tool.name)).toEqual(["later", "off"]);
  });

  it("counts tags from parent tasks", () => {
    const tasks = [
      { id: "parent", tags: [{ id: "shared" }, { id: "both" }] },
      { id: "child", parentId: "parent", tags: [{ id: "both" }, { id: "own" }] },
    ] as Task[];
    expect(taskTagIds(tasks, "child").sort()).toEqual(["both", "own", "shared"]);
  });
});

describe("PromptInspectorSection", () => {
  let harness: ReactDomHarness;
  let client: QueryClient;
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const container = () => harness.dom.container;
  const text = () => container().textContent ?? "";

  beforeEach(async () => {
    vi.stubGlobal("fetch", fetchMock);
    const stored = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
      removeItem: (key: string) => { stored.delete(key); },
    });
    apiMocks.fetchSettings.mockResolvedValue({ mcpServers: {}, identity: "Example" });
    fetchMock.mockImplementation(async () => Response.json(capture));
    apiMocks.fetchMcpServers.mockResolvedValue(servers);
    apiMocks.fetchTagMcpServers.mockResolvedValue([]);
    apiMocks.fetchTasks.mockResolvedValue([]);
    apiMocks.fetchModels.mockResolvedValue([]);
    apiMocks.fetchModelRoles.mockResolvedValue({ roles: [] });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    await harness.render(createElement(QueryClientProvider, { client }, createElement(PromptInspectorSection)));
    await waitUntilAct(harness.act, () => text().includes("2 of 3 on") && client.getQueryData(["settings"]) !== undefined);
  });

  afterEach(async () => {
    await harness.cleanup();
    client.clear();
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  async function press(label: string) {
    const button = findAllByTag(container(), "BUTTON").find((candidate) => (candidate.textContent ?? "").startsWith(label));
    if (!button) throw new Error(`No "${label}" button`);
    await harness.act(async () => { getReactProps(button)?.onClick?.({}); });
  }

  async function toggle(label: string, checked: boolean) {
    const row = findAllByTag(container(), "LABEL").find((candidate) => (candidate.textContent ?? "").startsWith(label));
    const input = findAllByTag(container(), "INPUT").find((candidate) => getReactProps(candidate)?.id === getReactProps(row)?.htmlFor);
    if (!input) throw new Error(`No "${label}" switch`);
    await harness.act(async () => { getReactProps(input)?.onChange?.({ target: { checked } }); });
  }

  async function show() {
    await press("Show prompt");
    await waitUntilAct(harness.act, () => text().includes("Base rules"));
  }

  const sentBody = (index: number) => JSON.parse(String(fetchMock.mock.calls[index]?.[1].body)) as PromptCaptureRequest;
  const shownText = () => findAllByTag(container(), "PRE").map((pre) => pre.textContent);

  it("lists a switched-off tool, marks the result out of date, then sends the tool", async () => {
    await show();
    expect(sentBody(0)).toEqual({ chatType: "task" });
    expect(text()).not.toContain("Out of date");

    await press("Tools: 2 of 2 on");
    await toggle("run_command", false);
    expect(text()).toContain("Out of date");
    expect(text()).toContain("Base rules");

    fetchMock.mockImplementation(async () => Response.json({ ...capture, tools: capture.tools.slice(0, 1) }));
    await press("Show prompt");
    await waitUntilAct(harness.act, () => !text().includes("Out of date"));
    expect(sentBody(1)).toEqual({ chatType: "task", disabledTools: ["run_command"] });
    expect(text()).toContain("Tools: 1 of 2 on");

    await toggle("run_command", true);
    expect(text()).toContain("Tools: 2 of 2 on");
  });

  it("shows a part's exact text only once opened, and the CLI's original on request", async () => {
    await show();
    expect(shownText()).toEqual([]);
    await press("Base rules");
    expect(shownText()).toEqual(["  # Rules\n<b>Be exact.</b>\n\n"]);
    await press("CLI original");
    expect(shownText()).toEqual(["CLI\n  rules"]);
  });

  it("sends once per run and drops the run when a choice changes", async () => {
    let finish: (response: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const button = findAllByTag(container(), "BUTTON").find((candidate) => candidate.textContent === "Show prompt");
    const click = getReactProps(button)?.onClick;
    await harness.act(async () => { click?.({}); click?.({}); });
    await waitUntilAct(harness.act, () => fetchMock.mock.calls.length > 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await press("Helm");
    expect(fetchMock.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    await harness.act(async () => { finish(Response.json(capture)); });
    expect(text()).toContain("Show prompt");
    expect(text()).not.toContain("Base rules");
  });

  /** Answers captures with the usual one and override requests with `answer`. */
  function answerOverrides(answer: () => Response) {
    fetchMock.mockImplementation(async (url) => url.includes("/overrides/") ? answer() : Response.json(capture));
  }
  const overrideCalls = () => fetchMock.mock.calls.filter(([url]) => url.includes("/overrides/"))
    .map(([url, init]) => [init.method, decodeURIComponent(url.split("/").at(-1) ?? ""), init.body ? JSON.parse(String(init.body)) : undefined]);
  const editor = () => getReactProps(findAllByTag(container(), "TEXTAREA")[0]);

  it("keeps the built-in GitHub server on when another server is switched off", async () => {
    await press("MCP servers: 2 of 3 on");
    await toggle("Notes", false);
    await show();
    expect(sentBody(0)).toEqual({ chatType: "task", mcpServerIds: ["github-mcp-server"] });
  });

  it("opens a part's row from Sections, then saves and resets it", async () => {
    let map: PromptOverrides = { "section:invented": { mode: "custom", text: "New words" }, "piece:elsewhere": { mode: "off" } };
    answerOverrides(() => Response.json(map));
    await show();
    await press("Base rules");
    await press("Edit Base rules");
    for (const shown of ["Invented section", "Extra piece", "Linked piece", "piece:elsewhere"]) expect(text()).toContain(shown);

    await press("Custom");
    expect(editor()?.value).toBe("Default words");
    await harness.act(async () => { editor()?.onChange({ target: { value: "New words" } }); });
    await press("Save");
    await waitUntilAct(harness.act, () => text().includes("Out of date"));
    expect(editor()?.value).toBe("New words");

    map = { "piece:elsewhere": { mode: "off" } };
    await press("Reset");
    await waitUntilAct(harness.act, () => findAllByTag(container(), "TEXTAREA").length === 0);
    expect(overrideCalls()).toEqual([
      ["PUT", "section:invented", { mode: "custom", text: "New words" }],
      ["DELETE", "section:invented", undefined],
    ]);
  });

  it("keeps the draft when a save fails, even after the row is collapsed", async () => {
    answerOverrides(() => Response.json({ error: "Disk full" }, { status: 500 }));
    await show();
    await press("Edit");
    await press("Invented section");
    await press("Custom");
    await harness.act(async () => { editor()?.onChange({ target: { value: "Draft words" } }); });
    await press("Save");
    await waitUntilAct(harness.act, () => text().includes("Disk full"));
    expect(text()).not.toContain("Out of date");
    await press("Invented section");
    expect(editor()).toBeNull();
    await press("Invented section");
    expect(editor()?.value).toBe("Draft words");
  });

  it("marks the result out of date when a setting the prompt uses changes", async () => {
    await show();
    await harness.act(async () => { client.setQueryData(["settings"], { mcpServers: {}, identity: "Example", theme: "dark" }); });
    expect(text()).not.toContain("Out of date");
    await harness.act(async () => { client.setQueryData(["settings"], { mcpServers: {}, identity: "Changed" }); });
    await waitUntilAct(harness.act, () => text().includes("Out of date"));
  });

  it("explains an error by its code and retries", async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({ code: "not_signed_in", error: "401" }, { status: 409 }));
    await press("Show prompt");
    await waitUntilAct(harness.act, () => text().includes("Copilot isn't signed in"));
    await press("Retry");
    await waitUntilAct(harness.act, () => text().includes("Base rules"));
    expect(text()).not.toContain("Copilot isn't signed in");
  });
});
