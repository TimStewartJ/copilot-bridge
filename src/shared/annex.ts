export const ANNEX_PROTOCOL = 2;

export const MAX_ANNEX_INSTALLER_BYTES = 4 * 1024 * 1024;
export type AnnexUpdateState = "current" | "manual" | "failed" | "unavailable" | "updating" | "legacy";
export type AnnexOffer =
  | { kind: "current" | "blocked"; release: string }
  | { kind: "install"; release: string; sha256: string; installer: string };

export function isAnnexRelease(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function annexInstallerRelease(platform: "linux" | "win32", text: string): string | undefined {
  const pattern = platform === "linux" ? /^release=([0-9a-f]{64})$/m : /^\$release = '([0-9a-f]{64})'$/m;
  return pattern.exec(text)?.[1];
}

export interface AnnexDevice {
  id: string;
  name: string;
  state: "pending" | "ready" | "full" | "offline" | "revoked";
  active?: number;
  capacity?: { used: number; limit: number };
  platform?: string;
  models?: string[];
  update?: AnnexUpdateState;
  release?: string;
}

export interface AnnexStatus {
  port: number | null;
  devices: AnnexDevice[];
}

// A dedicated UUIDv8 namespace stays remote even after deletion or database loss.
export function isAnnexSession(id: string): boolean {
  return id.slice(14, 18).toLowerCase() === "8aee";
}

export function isWireId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}
