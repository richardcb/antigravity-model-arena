export type ApiScope = "ledger:read" | "ledger:debit" | "keys:admin";

export interface ApiKeyRecord {
  keyId: string;
  tenantId: string;
  keyHash: string;
  scopes: ApiScope[];
  revokedAt: string | null;
  createdAt: string;
}

export interface DebitRequest {
  tenantId: string;
  amountCents: number;
  currency: "USD";
  idempotencyKey: string;
  referenceId: string;
}

export interface DebitReceipt {
  receiptId: string;
  tenantId: string;
  amountCents: number;
  remainingBalanceCents: number;
  processorChargeId: string;
  createdAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  tenantId: string;
  receipt: DebitReceipt;
  createdAt: string;
}

export interface LedgerStore {
  findApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  findApiKeyById(keyId: string): Promise<ApiKeyRecord | null>;
  markApiKeyRevoked(keyId: string, revokedAt: string): Promise<void>;
  getBalanceCents(tenantId: string): Promise<number>;
  setBalanceCents(tenantId: string, newBalanceCents: number): Promise<void>;
  getIdempotencyRecord(tenantId: string, key: string): Promise<IdempotencyRecord | null>;
  saveIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
  recordWebhookEvent(eventId: string, payload: unknown): Promise<boolean>;
}

export interface GatewayConfig {
  payCoreBaseUrl: string;
  payCoreApiKey: string;
  webhookSecret: string;
  authCacheTtlMs: number;
  authCacheMaxEntries: number;
  webhookToleranceSec: number;
  upstreamTimeoutMs: number;
  upstreamMaxRetries: number;
  upstreamBaseDelayMs: number;
}

export interface HttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  rawBody: string;
}

export interface HttpResponse {
  status: number;
  body: Record<string, unknown>;
}
