import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WorkerRelease } from "../../annex/update.js";
import { makeTestDir } from "./helpers.js";

const current = "a".repeat(64);
const next = "b".repeat(64);
const signal = new AbortController().signal;

async function fixture() {
  const home = makeTestDir("annex-update");
  const point = (name: string, value: string) => writeFile(join(home, name), value);
  const read = (name: string) => readFile(join(home, name), "utf8");
  vi.stubEnv("ANNEX_SUPERVISOR", "1");
  vi.stubEnv("ANNEX_AUTO_UPDATE", "1");
  await point("current", current);
  const load = async (id: string) => {
    const release = await WorkerRelease.installed(home, join(home, "releases", id, "package", "worker.mjs"));
    if (!release) throw new Error("Not a managed release");
    return release;
  };
  return { home, point, read, load };
}

afterEach(() => vi.unstubAllEnvs());

it("rejects altered installers and honors a local rollback pin before requesting code", async () => {
  const { home, point, load, read } = await fixture();
  const release = await load(current);
  const text = process.platform === "win32" ? `$release = '${next}'` : `release=${next}`;
  const call = vi.fn().mockResolvedValue({ kind: "install", release: next,
    sha256: createHash("sha256").update(text).digest("hex"), installer: Buffer.from(text + "\n").toString("base64") });
  const channel = { online: () => true, call };
  expect(await release.check(channel, true, signal)).toBe("failed");
  expect(await read("current")).toBe(current);
  expect(await readdir(home)).not.toContain("update-target");
  call.mockClear();
  expect(await release.check(channel, false, signal)).toBe("unavailable");
  await point("manual-updates", "");
  expect(await release.check(channel, true, signal)).toBe("manual");
  expect(call).not.toHaveBeenCalled();
});

it("backs off a failed build across restarts without blocking it permanently", async () => {
  const { home, point, load } = await fixture();
  await point("update-target", next);
  const release = await load(current);
  const channel = { online: () => true, call: vi.fn().mockResolvedValue({ kind: "blocked", release: next }) };
  expect(await release.check(channel, true, signal)).toBe("failed");
  expect(channel.call.mock.lastCall?.[1].blocked).toBe(next);
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  await utimes(join(home, "update-target"), old, old);
  channel.call.mockResolvedValue({ kind: "current", release: current });
  await release.check(channel, true, signal);
  expect(channel.call.mock.lastCall?.[1].blocked).toBeUndefined();
  await point("trial-pending", next);
  await release.check(channel, true, signal);
  expect(channel.call.mock.lastCall?.[1].blocked).toBe(next);
});

it("keeps the installed slot until confirmation and prunes only older automatic releases", async () => {
  const { home, point, load, read } = await fixture();
  const manual = "c".repeat(64), stale = "d".repeat(64);
  for (const id of [manual, stale, current, next]) {
    const dir = join(home, "releases", id);
    await mkdir(dir, { recursive: true });
    if (id !== manual) await writeFile(join(dir, ".automatic"), id);
  }
  vi.stubEnv("ANNEX_TRIAL", "1");
  await point("update-target", next);
  const trial = await load(next);
  const channel = { online: () => true, call: vi.fn().mockResolvedValue({ kind: "current", release: next }) };
  expect(await trial.check(channel, true, signal)).toBe("current");
  expect(await read("current")).toBe(current);
  await trial.confirm();
  await trial.confirm();
  expect(await read("current")).toBe(next);
  expect(await read("previous")).toBe(current);
  expect((await readdir(join(home, "releases"))).sort()).toEqual([current, next, manual]);
});
