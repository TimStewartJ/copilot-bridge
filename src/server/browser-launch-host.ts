// Host probes for browser-launch, split out so tests replace it (src/test-support/vitest-setup.ts).

import { constants } from "node:fs";
import { access, mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { homedir, platform, tmpdir } from "node:os";
import path from "node:path";

import { getProcessHost } from "./process-host.js";

export async function isExecutableFile(file: string): Promise<boolean> {
  try {
    await access(file, platform() === "win32" ? constants.F_OK : constants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** The parsed file, or undefined when it is missing or not JSON. */
export async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf-8"));
  } catch {
    return undefined;
  }
}

/** When the file was last replaced, in epoch milliseconds. Undefined when it cannot be read. */
export async function readModifiedAt(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return undefined;
  }
}

const DOWNLOAD_FOLDER = /^chrome-(\d+(?:\.\d+){3})$/;

/** The version in the name of the agent-browser download folder that holds the executable. */
function downloadFolderVersion(executablePath: string): string | undefined {
  const parent = path.dirname(executablePath);
  for (const folder of [parent, path.dirname(parent)]) {
    const version = path.basename(folder).match(DOWNLOAD_FOLDER)?.[1];
    if (version) return version;
  }
  return undefined;
}

/** Windows Chrome/Edge print nothing for --version (may open a window); read the version folder. */
async function readWindowsBrowserVersion(executablePath: string): Promise<string | undefined> {
  try {
    const versions = (await readdir(path.dirname(executablePath)))
      .filter((name) => /^\d+(\.\d+){3}$/.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return versions.at(-1) ?? downloadFolderVersion(executablePath);
  } catch {
    return downloadFolderVersion(executablePath);
  }
}

/** Where agent-browser's Chrome for Testing sits inside one of its download folders. */
function downloadedBinaryCandidates(folder: string): string[] {
  const name = platform();
  if (name === "win32") return [path.join(folder, "chrome.exe"), path.join(folder, "chrome-win64", "chrome.exe")];
  if (name === "darwin") {
    const app = path.join("Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");
    return [path.join(folder, app), path.join(folder, "chrome-mac-arm64", app), path.join(folder, "chrome-mac-x64", app)];
  }
  return [path.join(folder, "chrome"), path.join(folder, "chrome-linux64", "chrome")];
}

/** Newest Chrome for Testing from `agent-browser install` (~/.agent-browser/browsers), if any. */
export async function findDownloadedBrowser(home = homedir()): Promise<string | undefined> {
  const root = path.join(home, ".agent-browser", "browsers");
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return undefined;
  }
  const folders = names
    .filter((folderName) => DOWNLOAD_FOLDER.test(folderName))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const folder of folders) {
    for (const candidate of downloadedBinaryCandidates(path.join(root, folder))) {
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** What the browser says it is, such as "Google Chrome 154.0.8037.97". */
export async function readBrowserVersion(executablePath: string): Promise<string | undefined> {
  if (platform() === "win32") return readWindowsBrowserVersion(executablePath);
  try {
    const { stdout } = await getProcessHost().execFile(executablePath, ["--version"], {
      encoding: "utf-8",
      timeout: 5_000,
    });
    // The name and the number; a build may add a channel word after them.
    return stdout.match(/\S.*?\d+(\.\d+)+/)?.[0];
  } catch {
    return undefined;
  }
}

/** Generous for a cold start on a busy machine; a browser that is stuck counts as no answer. */
const WEBGL_PROBE_TIMEOUT_MS = 15_000;
const WEBGL_PROBE_PAGE = "data:text/html,<script>"
  + "const g=document.createElement('canvas').getContext('webgl');"
  + "const x=g&&g.getExtension('WEBGL_debug_renderer_info');"
  + "document.title=x?g.getParameter(x.UNMASKED_RENDERER_WEBGL):'none'</script>";

/** What draws WebGL in the browser when it starts with these arguments, on a profile of its own. */
export async function readWebGlRenderer(executablePath: string, args: readonly string[]): Promise<string | undefined> {
  let profileDir: string | undefined;
  try {
    profileDir = await mkdtemp(path.join(tmpdir(), "bridge-webgl-"));
    const { stdout } = await getProcessHost().execFile(
      executablePath,
      [...args, "--headless=new", "--no-first-run", `--user-data-dir=${profileDir}`, "--dump-dom", WEBGL_PROBE_PAGE],
      { encoding: "utf-8", timeout: WEBGL_PROBE_TIMEOUT_MS },
    );
    return stdout.match(/<title>([^<]+)<\/title>/)?.[1];
  } catch {
    return undefined;
  } finally {
    if (profileDir) await getProcessHost().removeTree(profileDir).catch(() => undefined);
  }
}
