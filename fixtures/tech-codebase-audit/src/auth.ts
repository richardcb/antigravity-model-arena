import crypto from "node:crypto";
import type { TenantAuthCache } from "./cache.js";
import type { ApiKeyRecord, ApiScope, GatewayConfig, LedgerStore } from "./types.js";

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export class AuthService {
  constructor(
    private readonly store: LedgerStore,
    private readonly cache: TenantAuthCache,
    private readonly config: GatewayConfig,
    private readonly nowSecFn: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  /**
   * Authenticates a bearer API key and verifies required scope.
   * Positive lookups are cached by SHA-256 keyHash for config.authCacheTtlMs (15m).
   */
  async authenticate(authHeader: string | undefined, requiredScope: ApiScope): Promise<ApiKeyRecord | null> {
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return null;
    }
    const rawKey = authHeader.slice("Bearer ".length).trim();
    if (!rawKey) return null;

    const keyHash = hashApiKey(rawKey);
    let record = this.cache.get(keyHash);
    if (!record) {
      record = await this.store.findApiKeyByHash(keyHash);
      if (!record || record.revokedAt !== null) {
        return null;
      }
      this.cache.set(keyHash, record);
    }

    if (record.revokedAt !== null) {
      return null;
    }
    if (!record.scopes.includes(requiredScope)) {
      return null;
    }
    return record;
  }

  /**
   * Revokes an API key in persistent storage and evicts it from TenantAuthCache.
   */
  async revokeApiKey(tenantId: string, keyId: string): Promise<{ revoked: boolean }> {
    const existing = await this.store.findApiKeyById(keyId);
    if (!existing || existing.tenantId !== tenantId) {
      return { revoked: false };
    }
    const nowIso = new Date(this.nowSecFn() * 1000).toISOString();
    await this.store.markApiKeyRevoked(keyId, nowIso);
    // Evict from cache immediately so revoked keys cannot authenticate
    this.cache.delete(keyId);
    return { revoked: true };
  }

  /**
   * Validates inbound PayCore webhook HMAC-SHA256 signature and replay window.
   */
  verifyWebhookSignature(
    rawBody: string,
    signatureHeader: string | undefined,
    timestampHeader: string | undefined
  ): boolean {
    if (!signatureHeader || !this.config.webhookSecret) {
      return false;
    }

    const ts = Number(timestampHeader);
    if (Math.abs(this.nowSecFn() - ts) > this.config.webhookToleranceSec) {
      return false;
    }

    const providedHex = signatureHeader.replace(/^sha256=/i, "").trim();
    const expectedHex = crypto
      .createHmac("sha256", this.config.webhookSecret)
      .update(rawBody, "utf8")
      .digest("hex");

    const expectedBuf = Buffer.from(expectedHex, "hex");
    const providedBuf = Buffer.from(providedHex, "hex");
    return crypto.timingSafeEqual(expectedBuf, providedBuf);
  }
}
