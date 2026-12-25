// Presses real controls under press.css in a real browser; `npm run check:browser`.

import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

// Use real browser lookups and agent-browser path; the mocked bare name fails on Windows.
vi.unmock("../../server/browser-launch-host.js");
vi.unmock("../../server/agent-browser-command.js");

const { ab } = await import("../../server/agent-browser.js");

/** The utilities stand in for Tailwind's, in its layer order. */
const page = (css: string) => `<!doctype html><html data-motion="full"><style>
@layer base, components, utilities;
${css}
@layer utilities { .transition-colors { transition-property: color, background-color; transition-duration: .15s } .absolute { position: absolute } }
body { margin: 0 } body > * { display: block; height: 40px; margin: 10px; width: 200px }
</style><body>
<button id="plain">Save</button>
<button id="utility" class="transition-colors">Save</button>
<button id="row" class="w-full text-left">A row</button>
<button id="choice" class="text-left ds-press-button">A choice</button>
<button id="off" disabled>Off</button>
<button id="unavailable" aria-disabled="true">Off</button>
<div id="parent" role="treeitem">Task <button id="child">+</button></div>
<label id="label">Pad <input id="switch" type="checkbox" role="switch"></label>
<a id="link" href="#x">Prose link</a>
<button id="busy" class="absolute" data-press-busy><span id="busy-label">Save</span></button>
</body></html>`;

it("shades what is pressed, shrinks buttons but not rows, and leaves the rest alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-press-check-"));
  const browserTarget = { mode: "public" as const, sessionName: `press-${randomUUID().slice(0, 8)}`, profileDir: join(dir, "profile") };
  const run = async (...command: [string, ...string[]]) => {
    const result = await ab(command, 60_000, { browserTarget });
    if (!result.ok) throw new Error(`${command.join(" ")}: ${result.output}`);
    return result.output;
  };
  const evaluate = async <T>(script: string): Promise<T> => {
    const value: unknown = JSON.parse(await run("eval", script));
    return (typeof value === "string" ? JSON.parse(value) : value) as T;
  };
  /** The press shade and scale of each named element while the pointer is down on the first. */
  const press = async (target: string, ...watch: string[]) => {
    const { x, y } = await evaluate<{ x: number; y: number }>(
      `(() => { const r = document.getElementById("${target}").getBoundingClientRect(); return JSON.stringify({ x: Math.round(r.x + 6), y: Math.round(r.y + r.height / 2) }) })()`,
    );
    await run("mouse", "move", String(x), String(y));
    await run("mouse", "down");
    // Longer than the shrink takes to settle.
    await run("wait", "200");
    const states = await evaluate<Array<[string, string]>>(
      `JSON.stringify(${JSON.stringify([target, ...watch])}.map((id) => { const s = getComputedStyle(document.getElementById(id)); return [s.getPropertyValue("--ds-press"), s.scale] }))`,
    );
    await run("mouse", "up");
    return states;
  };
  try {
    const css = await readFile(join(dirname(fileURLToPath(import.meta.url)), "press.css"), "utf8");
    const file = join(dir, "press.html");
    await writeFile(file, page(css));
    await run("open", pathToFileURL(file).href);

    expect(await press("plain", "row")).toEqual([["14%", "0.97"], ["0%", "none"]]);
    expect(await press("utility")).toEqual([["14%", "0.97"]]);
    expect(await press("row")).toEqual([["14%", "none"]]);
    expect(await press("choice")).toEqual([["14%", "0.97"]]);
    expect(await press("off")).toEqual([["0%", "none"]]);
    expect(await press("unavailable")).toEqual([["0%", "none"]]);
    expect(await press("child", "parent")).toEqual([["14%", "0.97"], ["0%", "none"]]);
    expect(await press("parent", "child")).toEqual([["14%", "none"], ["0%", "none"]]);
    expect(await press("label", "switch")).toMatchObject([expect.anything(), ["14%", "none"]]);
    expect(await press("link")).toEqual([["14%", "none"]]);
    expect(await press("busy")).toEqual([["0%", "none"]]);
    expect(await evaluate(
      `JSON.stringify([getComputedStyle(document.getElementById("busy")).position, getComputedStyle(document.getElementById("busy-label")).opacity])`,
    )).toEqual(["absolute", "0"]);

    // Touch only: a row fades in, and the button inside it does not wait with it.
    const delays = await evaluate<string[]>(`JSON.stringify(["row", "parent", "child", "plain"].map((id) => getComputedStyle(document.getElementById(id)).getPropertyValue("--ds-press-in")))`);
    expect(delays).toEqual(await evaluate("matchMedia('(hover: none)').matches") ? ["0.1s", "0.1s", "0s", "0s"] : ["0s", "", "0s", "0s"]);

    await run("eval", `document.documentElement.dataset.motion = "reduce"`);
    expect(await press("plain")).toEqual([["14%", "none"]]);
  } finally {
    await ab(["close"], 30_000, { browserTarget, skipRecovery: true });
    await rm(dir, { recursive: true, force: true });
  }
});
