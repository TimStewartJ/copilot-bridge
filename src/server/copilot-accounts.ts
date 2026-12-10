import { isRecord } from "../shared/is-record.js";
import type { CopilotAccount } from "../shared/copilot-accounts.js";

/** Borrowed credentials (gh CLI login, env tokens), which the account list does not switch to. */
const BORROWED_AUTH_TYPES = new Set(["gh-cli", "env"]);

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function accountKey(host: string, login: string): string {
  return `${host.replace(/\/+$/, "").toLowerCase()} ${login.toLowerCase()}`;
}

/** Token and borrowed logins can be absent from the account picker. */
export function authAccountKey(authInfo: unknown): string | null {
  if (!isRecord(authInfo)) return null;
  const login = text(authInfo.login) ?? (isRecord(authInfo.copilotUser) ? text(authInfo.copilotUser.login) : null);
  return login ? accountKey(text(authInfo.host) ?? "https://github.com", login) : null;
}

/** Usable entries of `account.getAllUsers`, keyed for quota lookups. */
export function signedInAccountIds(users: unknown): string[] {
  return toCopilotAccounts(users, undefined, new Map()).map((account) => account.id);
}

function usedPercent(quota: unknown): number | null {
  const premium = isRecord(quota) && isRecord(quota.quotaSnapshots) ? quota.quotaSnapshots.premium_interactions : undefined;
  if (!isRecord(premium) || premium.isUnlimitedEntitlement === true) return null;
  const remaining = premium.remainingPercentage;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return null;
  return Math.min(100, Math.max(0, 100 - remaining));
}

/** account.getAllUsers entries for the account list; only these fields leave, never tokens. */
export function toCopilotAccounts(
  users: unknown,
  currentAuthInfo: unknown,
  quotaById: ReadonlyMap<string, unknown>,
): CopilotAccount[] {
  const currentKey = authAccountKey(currentAuthInfo);
  const seen = new Set<string>();
  const accounts: CopilotAccount[] = [];
  for (const user of Array.isArray(users) ? users : []) {
    if (!isRecord(user) || !isRecord(user.authInfo)) continue;
    const info = user.authInfo;
    const id = text(user.selectionId);
    const host = text(info.host) ?? "https://github.com";
    const copilotUser = isRecord(info.copilotUser) ? info.copilotUser : undefined;
    const login = text(info.login) ?? text(copilotUser?.login);
    if (!id || !login || BORROWED_AUTH_TYPES.has(String(info.type))) continue;
    const key = accountKey(host, login);
    if (seen.has(key)) continue;
    seen.add(key);
    const organizations = Array.isArray(copilotUser?.organization_login_list)
      ? copilotUser.organization_login_list.filter((org): org is string => typeof org === "string")
      : [];
    accounts.push({
      id,
      host,
      login,
      plan: text(copilotUser?.copilot_plan),
      organizations,
      active: key === currentKey,
      usedPercent: usedPercent(quotaById.get(id)),
    });
  }
  return accounts;
}
