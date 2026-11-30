# Operational Runbook — Ledger Gateway v1.4.2

## Production Incident Notes (Last 30 Days)

- **Ticket OPS-412 (Nov 4):** Enterprise tenant `acme-corp` rotated a leaked API key via `POST /v1/keys/revoke` (received `200 OK`) after a CI leak, yet reported unauthorized `POST /v1/debits` calls succeeding for ~11 minutes after revocation. Support suspected client-side caching.
- **Ticket OPS-439 (Nov 11):** During a 90-second PayCore latency spike (~4.5s upstream response times), 7 tenants reported duplicate PayCore capture charges for the same `referenceId` despite sending a valid `Idempotency-Key` header.
- **Ticket OPS-451 (Nov 18):** Two high-volume tenants hit negative effective credit balances after bursty parallel checkout submissions, even though `InsufficientFundsError` is enforced on every debit.
- **Ticket OPS-460 (Nov 22):** Security scanner sent malformed hex strings and omitted `X-Webhook-Timestamp` on `/v1/webhooks/paycore`; gateway logged uncaught `RangeError` stack traces on malformed signatures.

## Deployment Context

- Runs as 4 stateless Node.js 22 pods behind an ALB.
- Production `LedgerStore` wraps PostgreSQL 16 (read-committed isolation) with simple `SELECT` / `UPDATE` queries mirroring `src/store-memory.ts`.
- `AUTH_CACHE_TTL_MS` is set to default `900000` (15 minutes) in production.
