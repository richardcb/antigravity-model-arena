import type { ApiKeyRecord } from "./types.js";

interface CacheEntry {
  record: ApiKeyRecord;
  expiresAt: number;
}

/**
 * Simple in-memory TTL cache for authenticated API key records.
 * Entries are keyed by caller-supplied cache keys (SHA-256 key hashes from AuthService).
 */
export class TenantAuthCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  get(cacheKey: string): ApiKeyRecord | null {
    const entry = this.entries.get(cacheKey);
    if (!entry) return null;
    if (this.nowFn() >= entry.expiresAt) {
      this.entries.delete(cacheKey);
      return null;
    }
    return entry.record;
  }

  set(cacheKey: string, record: ApiKeyRecord): void {
    if (this.entries.size >= this.maxEntries && !this.entries.has(cacheKey)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(cacheKey, {
      record,
      expiresAt: this.nowFn() + this.ttlMs,
    });
  }

  delete(cacheKey: string): boolean {
    return this.entries.delete(cacheKey);
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }
}
