import type { ApiKeyRecord, IdempotencyRecord, LedgerStore } from "./types.js";

/**
 * In-memory reference LedgerStore implementation used by local staging and integration harnesses.
 * Note: introduces small async ticks to simulate PostgreSQL/Redis round-trip latency.
 */
export class InMemoryLedgerStore implements LedgerStore {
  private readonly keysById = new Map<string, ApiKeyRecord>();
  private readonly keysByHash = new Map<string, ApiKeyRecord>();
  private readonly balances = new Map<string, number>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly webhookEvents = new Map<string, unknown>();

  seedApiKey(record: ApiKeyRecord): void {
    this.keysById.set(record.keyId, { ...record });
    this.keysByHash.set(record.keyHash, { ...record });
  }

  seedBalance(tenantId: string, cents: number): void {
    this.balances.set(tenantId, cents);
  }

  async findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    await Promise.resolve();
    const rec = this.keysByHash.get(keyHash);
    return rec ? { ...rec } : null;
  }

  async findApiKeyById(keyId: string): Promise<ApiKeyRecord | null> {
    await Promise.resolve();
    const rec = this.keysById.get(keyId);
    return rec ? { ...rec } : null;
  }

  async markApiKeyRevoked(keyId: string, revokedAt: string): Promise<void> {
    await Promise.resolve();
    const rec = this.keysById.get(keyId);
    if (!rec) return;
    rec.revokedAt = revokedAt;
    const byHash = this.keysByHash.get(rec.keyHash);
    if (byHash) {
      byHash.revokedAt = revokedAt;
    }
  }

  async getBalanceCents(tenantId: string): Promise<number> {
    await Promise.resolve();
    return this.balances.get(tenantId) ?? 0;
  }

  async setBalanceCents(tenantId: string, newBalanceCents: number): Promise<void> {
    await Promise.resolve();
    this.balances.set(tenantId, newBalanceCents);
  }

  async getIdempotencyRecord(tenantId: string, key: string): Promise<IdempotencyRecord | null> {
    await Promise.resolve();
    return this.idempotency.get(`${tenantId}:${key}`) ?? null;
  }

  async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    await Promise.resolve();
    this.idempotency.set(`${record.tenantId}:${record.idempotencyKey}`, record);
  }

  async recordWebhookEvent(eventId: string, payload: unknown): Promise<boolean> {
    await Promise.resolve();
    if (this.webhookEvents.has(eventId)) return false;
    this.webhookEvents.set(eventId, payload);
    return true;
  }
}
