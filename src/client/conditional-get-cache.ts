// The tunnel relay sends no-store, so the browser never revalidates; send If-None-Match ourselves.

export const CONDITIONAL_GET_CACHE_LIMIT = 64;

interface ConditionalGetEntry {
  etag: string;
  result: unknown;
}

export class ConditionalGetCache {
  private readonly entries = new Map<string, ConditionalGetEntry>();

  constructor(private readonly limit = CONDITIONAL_GET_CACHE_LIMIT) {}

  /** A 304 validates the body paired with the sent ETag, even if the entry is evicted. */
  prepare(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    return {
      headers: { "If-None-Match": entry.etag },
      reuseIfNotModified: (status: number | undefined) => {
        if (status !== 304) return undefined;
        // Refresh recency without undoing an eviction or overwriting a newer response.
        if (this.entries.get(key) === entry) {
          this.entries.delete(key);
          this.entries.set(key, entry);
        }
        return entry;
      },
    };
  }

  remember(key: string, etag: string | null | undefined, result: unknown): void {
    if (!etag) {
      this.entries.delete(key);
      return;
    }
    this.entries.delete(key);
    this.entries.set(key, { etag, result });
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  forget(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export function readEtagHeader(res: { headers?: { get?(name: string): string | null } } | undefined): string | null {
  try {
    return res?.headers?.get?.("etag") ?? null;
  } catch {
    return null;
  }
}
