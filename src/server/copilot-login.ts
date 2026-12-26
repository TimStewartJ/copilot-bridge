import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../shared/is-record.js";
import { parseJsonc } from "./jsonc.js";

/** Plain account ids (host, login), no secrets; the token stays in the OS credential store. */
const LOGIN_POINTER_FIELDS = ["loggedInUsers", "lastLoggedInUser"] as const;

/** Plaintext tokens when no keyring; copy only signed-in accounts', to a user-only file. */
const PLAINTEXT_TOKENS_FIELD = "authTokens";

function tokenEntries(config: Record<string, unknown>, users: readonly unknown[]): Record<string, unknown> | undefined {
  const tokens = config[PLAINTEXT_TOKENS_FIELD];
  if (!isRecord(tokens)) return undefined;
  const keys = users.flatMap((user) =>
    isRecord(user) && typeof user.host === "string" && typeof user.login === "string" ? [`${user.host}:${user.login}`] : []);
  const entries = Object.entries(tokens).filter(([key]) => keys.some((user) => key === user || key.startsWith(`${user}:`)));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** The sign-in fields of a Copilot config.json and nothing else; undefined when signed out. */
export function selectCopilotLogin(
  config: Record<string, unknown>,
  options: { activeAccountOnly?: boolean } = {},
): Record<string, unknown> | undefined {
  const listed = Array.isArray(config.loggedInUsers) ? config.loggedInUsers : [];
  if (options.activeAccountOnly) {
    const active: unknown = config.lastLoggedInUser ?? listed[0];
    if (!active) return undefined;
    const tokens = tokenEntries(config, [active]);
    return { loggedInUsers: [active], lastLoggedInUser: active, ...(tokens ? { [PLAINTEXT_TOKENS_FIELD]: tokens } : {}) };
  }
  const pointer: Record<string, unknown> = {};
  for (const field of LOGIN_POINTER_FIELDS) {
    if (config[field] !== undefined) pointer[field] = config[field];
  }
  if (Object.keys(pointer).length === 0) return undefined;
  const tokens = tokenEntries(config, [...listed, ...(config.lastLoggedInUser ? [config.lastLoggedInUser] : [])]);
  return { ...pointer, ...(tokens ? { [PLAINTEXT_TOKENS_FIELD]: tokens } : {}) };
}

/** Reads a JSON-with-comments object; undefined when the file is missing or unreadable. */
export async function readJsoncObject(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = parseJsonc(await readFile(path, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Signs a new private Copilot home in as the source home's active account. */
export async function copyActiveCopilotLogin(sourceHome: string, targetHome: string): Promise<boolean> {
  const config = await readJsoncObject(join(sourceHome, "config.json"));
  const login = config && selectCopilotLogin(config, { activeAccountOnly: true });
  if (!login) return false;
  await mkdir(targetHome, { recursive: true, mode: 0o700 });
  await writeFile(join(targetHome, "config.json"), JSON.stringify(login), { mode: 0o600, flag: "wx" });
  return true;
}
