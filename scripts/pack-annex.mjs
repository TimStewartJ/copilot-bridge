import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, cp, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const { engines, license, version } = JSON.parse(await readFile("package.json", "utf8"));
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
const packages = {};
function include(name, parent = "") {
  const top = `node_modules/${name}`;
  const path = lock.packages[`${parent}/${top}`] ? `${parent}/${top}` : top;
  const pkg = lock.packages[path];
  if (!pkg?.integrity || !pkg.resolved?.startsWith("https://registry.npmjs.org/")) throw Error(`Unpinned Annex dependency: ${name}`);
  if (!packages[path]) {
    packages[path] = pkg;
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) include(dep, path);
  }
  return pkg.version;
}
const dependencies = Object.fromEntries(["@github/copilot", "@microsoft/copilot-sdk", "ws", "koffi", "vscode-jsonrpc"].map(name => [name, include(name)]));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const dir = await mkdtemp(join(tmpdir(), "bridge-annex-pack-"));
try {
  await build({ entryPoints: ["src/annex/worker.ts"], outfile: join(dir, "worker.mjs"),
    platform: "node", target: "node22", bundle: true, packages: "external", format: "esm" });
  await copyFile("LICENSE", join(dir, "LICENSE"));
  await build({ entryPoints: ["src/packages/spawn-offthread/src/worker.ts", "src/server/windows-process-table-worker.ts"],
    entryNames: "[name]", outdir: dir, platform: "node", bundle: true, packages: "external", format: "esm" });
  await cp("skills", join(dir, "skills"), { recursive: true });
  const name = "bridge-annex";
  packages[""] = { name, version, engines, license, type: "module", private: true, bin: { "bridge-annex": "worker.mjs" }, dependencies };
  await writeFile(join(dir, "package.json"), JSON.stringify(packages[""]));
  await writeFile(join(dir, "npm-shrinkwrap.json"), JSON.stringify({ name, version, lockfileVersion: 3, packages }));
  execFileSync(process.execPath, [process.env.npm_execpath, "pack", "--ignore-scripts", "--quiet"], { cwd: dir });
  const bytes = await readFile(join(dir, `bridge-annex-${version}.tgz`));
  await writeFile(join("dist", "annex-worker.tgz"), bytes);
  for (const file of ["install-annex.sh", "install-annex.ps1"]) {
    const template = (await readFile(join("scripts", file), "utf8")).replaceAll("\r\n", "\n");
    const temp = join("dist", `.installer-${randomUUID()}`);
    try {
      await writeFile(temp, template.replace("__PAYLOAD__", bytes.toString("base64"))
        .replace("__HASH__", digest(bytes)).replace("__RELEASE__", digest(digest(bytes) + template)));
      await rename(temp, join("dist", file));
    } finally { await rm(temp, { force: true }); }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
