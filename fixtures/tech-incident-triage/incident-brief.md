# Incident Brief — SEV-1 Checkout Outage (2026-11-14)

**Incident ID:** `INC-2026-1114-CHK`  
**Service:** `checkout-api` (Production US-East)  
**Reported Window:** ~14:00–14:35 UTC, November 14, 2026  
**Prepared By:** On-Call Incident Commander

## Initial Triage Summary

Around **14:08–14:10 UTC**, PagerDuty fired high-severity alerts for elevated checkout `503`/`504` rates and p99 latency >10 seconds. Initial log grep by the on-call engineer showed a massive spike of **`ERROR: redis_promo_cache_timeout`** messages starting right around `14:00 UTC` (shortly after `promo-worker v2.14.0` deployed at `13:55 UTC`).

On-call initially suspected Redis promo-cache timeouts were exhausting checkout worker threads and disabled the promo cache feature flag at `14:26 UTC`. However, errors did not subside until `checkout-api` was rolled back to `v4.8.1` at `14:32 UTC`.

## Artifacts in This Folder

- `deploy-history.yaml` — Production deploys and operational actions between 12:00 and 15:00 UTC.
- `gateway_metrics.csv` — 1-minute edge gateway and DB connection pool metrics (`13:45`–`14:45 UTC`).
- `app_logs.jsonl` — Structured application, cron worker, and checkout request logs (`13:50`–`14:40 UTC`).

## Questions for Post-Incident Review

1. What was the **true root cause and cascading failure mechanism** (and why did disabling Redis promo cache at `14:26` fail to recover the service)?
2. Reconstruct an **exact minute-by-minute causal timeline** backed by metrics and log events.
3. Quantify the **exact customer and revenue (GMV) impact**, distinguishing raw gateway/log `5xx` error counts from **distinct failed orders** and **permanently lost orders/GMV** (accounting for client retries).
4. Recommend concrete **immediate guardrails** and **structural fixes** (DB pooling, audit logging, retry policy, deploy safety) with explicit tradeoffs.
