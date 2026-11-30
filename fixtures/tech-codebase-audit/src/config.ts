import type { GatewayConfig } from "./types.js";

export function loadGatewayConfig(env: Record<string, string | undefined> = process.env): GatewayConfig {
  return {
    payCoreBaseUrl: env.PAYCORE_BASE_URL ?? "https://api.paycore.internal/v2",
    payCoreApiKey: env.PAYCORE_API_KEY ?? "",
    webhookSecret: env.PAYCORE_WEBHOOK_SECRET ?? "",
    authCacheTtlMs: Number(env.AUTH_CACHE_TTL_MS ?? 15 * 60 * 1000), // 15 minutes
    authCacheMaxEntries: Number(env.AUTH_CACHE_MAX_ENTRIES ?? 5000),
    webhookToleranceSec: Number(env.WEBHOOK_TOLERANCE_SEC ?? 300), // 5 minutes
    upstreamTimeoutMs: Number(env.UPSTREAM_TIMEOUT_MS ?? 4000),
    upstreamMaxRetries: Number(env.UPSTREAM_MAX_RETRIES ?? 3),
    upstreamBaseDelayMs: Number(env.UPSTREAM_BASE_DELAY_MS ?? 250),
  };
}
