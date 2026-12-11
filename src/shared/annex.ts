export const ANNEX_PROTOCOL = 2;

export interface AnnexDevice {
  id: string;
  name: string;
  state: "pending" | "ready" | "full" | "offline" | "revoked";
  active?: number;
  capacity?: { used: number; limit: number };
  platform?: string;
  models?: string[];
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
