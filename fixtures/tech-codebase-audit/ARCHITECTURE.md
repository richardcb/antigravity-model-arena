# Ledger Gateway Architecture

## Overview

`ledger-gateway` is a lightweight TypeScript HTTP service that sits between customer applications and our external card processor (`PayCore`). It authenticates tenant API keys, verifies inbound processor webhooks, debits prepaid tenant credit balances, and forwards settlement capture requests to `PayCore`.

## Security & Consistency Guarantees

1. **Immediate API Key Revocation (<1s):**
   API key lookups are cached in `TenantAuthCache` for 15 minutes to keep p99 auth latency under 2ms. Whenever a tenant revokes a key via `AuthService.revokeApiKey()`, the service synchronously purges the cached entry so revoked credentials cannot be used on subsequent requests.

2. **Webhook Authenticity & Replay Protection:**
   Inbound `PayCore` webhooks are verified with HMAC-SHA256 in constant time (`crypto.timingSafeEqual`) and rejected if the `X-Webhook-Timestamp` header is more than 5 minutes old.

3. **Atomic, Strictly Idempotent Credit Debits:**
   `LedgerService.debitCredits()` prevents overdrafts and duplicate charges under concurrent traffic by enforcing per-tenant serialization and locking the `idempotencyKey` before invoking `PayCore`.

4. **Safe Retries on Transient Upstream Failures:**
   `postWithRetry()` retries `429`, `5xx`, and network timeout errors with exponential backoff while preserving the same `X-Idempotency-Key` across attempts so retries never double-charge a tenant.

## Module Layout

- `src/types.ts` — Shared domain models, HTTP interfaces, and storage contracts.
- `src/config.ts` — Runtime configuration defaults and environment parsing.
- `src/cache.ts` — In-memory TTL cache for tenant API key records.
- `src/auth.ts` — API key verification, key revocation, and webhook signature validation.
- `src/retry.ts` — Resilient HTTP client for outbound `PayCore` calls.
- `src/ledger.ts` — Credit balance accounting, idempotency checks, and settlement capture.
- `src/server.ts` — HTTP request router tying authentication, webhooks, and debit endpoints together.
