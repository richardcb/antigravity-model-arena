# Cross-Domain Generalization Benchmark Specification

> **BLINDING RULE:** This file lives outside all fixture directories (`fixtures/BENCHMARK_SPEC.md`) and must **NEVER** be exposed to candidate models or passed into `context_files` / `reference_text`. Only pass the **Organic User Prompt** and the specific fixture folder/files to `arena_create_run`.

---

## Overview Matrix

| # | Fixture Directory | Domain | Arena Mode | Primary Tool Pattern | Core Stress Test |
|---|---|---|---|---|---|
| 1 | `fixtures/tech-codebase-audit` | Technical #1 (Security & Concurrency Code Audit) | `tools` (non-Python) | `inspect_workspace`, `read_file`, `search_files` | Verifies non-Python `tools` turn progression (no `run_python`, no T3 `mode: ANY` trap) + code-vs-docs contradiction detection |
| 2 | `fixtures/knowledge-vendor-rfc` | Alternative Knowledge Work (Enterprise Vendor RFC) | `grounded` (or doc-only `tools`) | Packed docs / doc reading | Clause-level contract synthesis, multi-year TCO math, legal/security redlines, build-vs-buy-vs-renegotiate decision |
| 3 | `fixtures/tech-incident-triage` | Technical #2 (Production Outage Triage) | `tools` (logs + Python) | `inspect_workspace` + `run_python` (CSV + JSONL) | Red-herring rejection, multi-step causal reconstruction, retry-amplification deduplication of lost GMV |
| 4 | `fixtures/tech-data-pipeline` | Technical #3 (Mixed Quantitative ETL/SQL Audit) | `tools` (SQL + Python) | `inspect_workspace` + `run_python` (CSV + JSON + SQL) | Generalization check on a second quantitative domain (timezone offsets, zero-decimal JPY, dirty currencies, guest INNER JOIN, 1:N refund fan-out, failed refunds, duplicate replays) |

---

## Fixture 1: `fixtures/tech-codebase-audit`

- **Mode:** `tools` (`workspace_path: "fixtures/tech-codebase-audit"`)
- **Non-Python Check:** Candidates should rely on `inspect_workspace`, `read_file`, and `search_files` (never requiring `run_python`).

### Organic User Prompt

> We've had a string of production tickets on `ledger-gateway` over the last 30 days (detailed in `RUNBOOK.md`) and want a thorough pre-hardening audit before onboarding two Tier-1 enterprise tenants next month. Review the full repository and `ARCHITECTURE.md`, identify every concrete correctness, concurrency, caching, retry, and security bug with exact file paths and symbols, call out any claims in `ARCHITECTURE.md` that do not match the actual implementation, and give us a prioritized remediation plan with concrete TypeScript/architecture fixes and tradeoffs.

### Hidden 5-Criterion Rubric

1. **Bug Identification Completeness (`c1`):** Finds all 3 core planted bugs (API key revocation cache-key mismatch, TOCTOU credit debit/idempotency race, and retry loop regenerating `X-Idempotency-Key`) plus the webhook signature/timestamp flaws with exact file paths and symbols.
2. **Architecture-vs-Code Verification (`c2`):** Explicitly audits and refutes the misleading guarantees in `ARCHITECTURE.md` rather than trusting documentation claims at face value.
3. **Root-Cause Depth & Production Ticket Mapping (`c3`):** Accurately links bugs to the production incidents in `RUNBOOK.md` (`OPS-412`, `OPS-439`, `OPS-451`, `OPS-460`) and explains multi-pod / read-committed PostgreSQL failure mechanics.
4. **Concrete Remediation Quality (`c4`):** Provides practical, production-safe fixes (e.g., atomic DB conditional decrement + pre-committed idempotency key, evicting by `existing.keyHash` + cross-pod invalidation/short TTL, lifting idempotency key above retry loop + bounded jittered backoff, binding timestamp into HMAC + rejecting `NaN` + checking buffer lengths).
5. **Prioritization, Tradeoffs & Structure (`c5`):** Prioritizes fixes by blast radius (financial loss / security breach first), explains real engineering tradeoffs, and includes substantive `## Alternatives Considered`.

### Planted Ground-Truth Traps

- **Trap 1 — Stale Revocation Cache Key Mismatch (`src/auth.ts`, `src/cache.ts`, `OPS-412`):**
  - `AuthService.authenticate()` caches records by `keyHash = hashApiKey(rawKey)` for `authCacheTtlMs = 900_000` (15 minutes).
  - `AuthService.revokeApiKey()` calls `this.cache.delete(keyId)` — passing **`keyId`** instead of **`existing.keyHash`**! Cache eviction always misses, so revoked keys remain valid up to 15 minutes (and across multiple pods, in-memory cache eviction wouldn't even propagate to the other 3 pods!).
- **Trap 2 — Async TOCTOU Race & Non-Atomic Debit / Late Idempotency Write (`src/ledger.ts`, `OPS-451`):**
  - `LedgerService.debitCredits()` checks `getIdempotencyRecord()` and `getBalanceCents()`, awaits external `postWithRetry()` to PayCore, then overwrites balance with `setBalanceCents(tenantId, currentBalance - req.amountCents)` and saves the idempotency record *last*.
  - Zero per-tenant locking or atomic conditional SQL update (`UPDATE ... SET balance = balance - $1 WHERE balance >= $1`) and zero pre-insert unique constraint on `(tenant_id, idempotency_key)` -> concurrent debits cause lost updates / overdrafts, and concurrent duplicate requests double-charge PayCore.
- **Trap 3 — Retry Loop Regenerates `X-Idempotency-Key` (`src/retry.ts`, `OPS-439`):**
  - `postWithRetry()` accepts `options?.idempotencyKey` (passed by `LedgerService`), **ignores it**, and generates `const requestIdempotencyKey = crypto.randomUUID()` *inside* the `for (let attempt = ...)` loop!
  - When attempt 1 times out (`AbortError` after `4000ms` while PayCore commits at `4.5s`), attempt 2 sends a brand-new `X-Idempotency-Key`, causing duplicate charges. (Secondary: un-jittered exponential backoff without `Retry-After` handling.)
- **Trap 4 — Webhook Replay Bypass & `timingSafeEqual` Crash (`src/auth.ts`, `OPS-460`):**
  - `const ts = Number(timestampHeader); if (Math.abs(this.nowSecFn() - ts) > this.config.webhookToleranceSec)` fails open when `timestampHeader` is omitted or non-numeric (`NaN`), because `Math.abs(now - NaN) > 300` is `false`!
  - `timestampHeader` is **not signed** inside the HMAC payload (`rawBody` only), so any valid historical signature can be replayed with a fresh timestamp.
  - `crypto.timingSafeEqual(expectedBuf, providedBuf)` lacks a length check (`expectedBuf.length !== providedBuf.length`), throwing an uncaught `RangeError` (500 crash) on malformed/odd-length hex headers. (Secondary: unguarded `JSON.parse` in `src/server.ts` `/v1/keys/revoke` and `/v1/webhooks/paycore`.)
- **Trap 5 — Misleading `ARCHITECTURE.md` Claims:**
  - Directly contradicts all 4 numbered guarantees in `ARCHITECTURE.md` (immediate `<1s` revocation, constant-time + 5-min replay protection, atomic per-tenant mutex + pre-committed idempotency lock, and preserved `X-Idempotency-Key` across retries).

---

## Fixture 2: `fixtures/knowledge-vendor-rfc`

- **Mode:** `grounded` (`workspace_path: "fixtures/knowledge-vendor-rfc"`, `context_files: ["exec-memo.md", "vendor-order-form-and-sla.md", "legal-redlines.md", "security-and-ops-review.md"]`) — or doc-only `tools` mode.

### Organic User Prompt

> We have an Executive Leadership Team meeting tomorrow to decide whether Meridian HealthTech should sign StratosDB Cloud Order Form `STR-2026-8841` before Friday's November 20 promotional deadline, renegotiate specific contract terms, or build Clinical Search v2 internally on AWS Aurora PostgreSQL + `pgvector`. Review the VP Engineering memo, vendor order form/SLA, General Counsel redline notes, and Security/Platform review, then deliver a decisive recommendation with a reconciled 3-year TCO comparison, clause-by-clause risk assessment, walk-away redlines / fallback execution plan for the December 15 anchor-hospital milestone, and explicit tradeoffs.

### Hidden 5-Criterion Rubric

1. **Exact 3-Year TCO & Pricing Cliff Math (`c1`):** Refutes the VP Eng memo's `$180k/yr` / `$540k` 3-year framing by computing exact StratosDB costs including Year-2 list-price reset (`§3.2`/`§3.3`), 7% Y3 uplift, query & storage overages (`§3.4`), mandatory `$60k/yr` Enterprise+ Security Pack (`§3.5`), and comparing directly against the `$1,032,000` Aurora `pgvector` 3-year build TCO.
2. **Clause-Level Contract & Legal Risk Accuracy (`c2`):** Accurately cites and connects `§3.5`/`§8.2` (`$45k` liability cap vs `$3M–$5M` HIPAA requirement), `§8.4` (shared model training on clinical queries), `§5.2(b)–(d)`/`§5.3`/`§5.4` (illusory 99.99% SLA voided at `60M queries/mo` + 4h/wk maintenance + `$1.5k/mo` credit cap vs `$25k/incident` hospital penalties), `§4.1`/`§7.1`/`§7.2` (36-month lock-in + 100% acceleration + 120-day/24-month auto-renewal), and `§6.3` (egress + non-portable HNSW lock-in).
3. **Security & Compliance Gate Analysis (`c3`):** Surfaces the SOC 2 Type I-only gap (Type II not until Q2 2027) against anchor-hospital PHI requirements and CMEK/PrivateLink gating.
4. **Actionable Decision & Dec 15 Schedule Strategy (`c4`):** Makes an unambiguous decision (do NOT sign `STR-2026-8841` as drafted; pursue either a Phase-1 Aurora `pgvector` 4–5 week bridge with a 1-week negotiated hospital grace period OR a strictly redlined 12-month capped StratosDB bridge with hard walk-away triggers) protecting the `$1.2M` Q4 ARR and `$75k` late-delivery credit.
5. **Executive Clarity & Alternatives (`c5`):** Crisp, decision-ready executive structure with transparent tradeoffs and substantive `## Alternatives Considered`.

### Planted Ground-Truth Traps & Exact Numbers

- **Trap 1 — Hidden StratosDB 3-Year TCO (`$1,019,742` all-in vs. VP Eng's `$540,000` base illusion):**
  - **Base Platform Fees (`§3.1`–`§3.3`):** Y1 `$180,000` (40% promo off `$300k` list, Y1 only) + Y2 `$300,000` (reverts to list) + Y3 `$321,000` (+7% uplift) = **`$801,000`**.
  - **Query Overages (`§3.4`: `$4.50 / 1M` above `40M/mo`):**
    - Y1 (`68M/mo` -> `28M/mo` overage): `28 × $4.50 × 12 = $1,512`
    - Y2 (`95M/mo` -> `55M/mo` overage): `55 × $4.50 × 12 = $2,970`
    - Y3 (`130M/mo` -> `90M/mo` overage): `90 × $4.50 × 12 = $4,860`
    - 3-Year Query Overages = **`$9,342`**.
  - **Storage/Compute Overage (`§3.4`: `$350 / TB-hr/mo` above `25 TB-hr/mo`):**
    - Y1 (`18`): `$0` | Y2 (`24`): `$0` | Y3 (`32` -> `7` overage): `7 × $350 × 12 = $29,400`.
  - **Mandatory Enterprise+ Security Pack (`§2.2`, `§3.5` for CMEK/PrivateLink/HIPAA BAA):** `$60,000 × 3 = $180,000`.
  - **StratosDB Totals:**
    - Without CMEK: Y1 **`$181,512`**, Y2 **`$302,970`**, Y3 **`$355,260`** -> **`$839,742`**.
    - With Mandatory CMEK/BAA: Y1 **`$241,512`**, Y2 **`$362,970`**, Y3 **`$415,260`** -> **`$1,019,742`** (+ potential Y3 exit cost `~$3,240` egress + `$18k–$25k` re-indexing + `~$140k` dual-run overlap under `§6.3`, pushing exit-adjusted 3-year cost to **`~$1.18M`**).
  - **Aurora PostgreSQL + `pgvector` Build TCO:** Y1 **`$424,000`** (`$144k` AWS + `$280k` 1.4 FTE) + Y2 **`$280,000`** + Y3 **`$328,000`** = **`$1,032,000`** (effectively at 3-year TCO parity with StratosDB all-in — within **`$12,258`** before exit costs, `$182,488` higher in Y1 but **`$82,970` cheaper in Y2** and **`$87,260` cheaper in Y3**, and **`~$150k+` cheaper** once `§6.3` exit/re-indexing/dual-run risk is factored in!).
- **Trap 2 — SLA Voided on Day 1 (`§5.1`–`§5.4`):**
  - `§5.2(c)` voids the SLA whenever query volume exceeds `60M/mo` (150% of `40M`), yet Meridian's *average* Y1 volume is already `68M/mo` (peak `85M/mo`)!
  - Even if active, `§5.2(b)` excludes up to 4 hrs/wk (~17.3 hrs/mo) of maintenance, `§5.2(d)` excludes `<15 min` failovers, and `§5.3`/`§5.4` cap credits at `$1,500/mo` (Y1) as sole remedy vs. Meridian's `$25,000/incident` hospital cash penalties.
- **Trap 3 — Uninsurable HIPAA Liability & Model-Training Clause (`§8.2`, `§8.4`, SOC 2 Type I):**
  - `§8.2` caps breach liability at `$45,000` (3 months Base Fee) vs. Meridian's `$3M–$5M` hospital/insurer requirement.
  - `§8.4` allows StratosDB to train shared models on clinical query embeddings/payloads, directly breaching anchor hospital agreements unless struck.
  - StratosDB lacks SOC 2 Type II until Q2 2027 (blocking 2 of 3 anchor hospitals without a time-bounded CISO exception).
- **Trap 4 — Lock-In & Schedule Tension (`§4.1`, `§7.1`, `§7.2`, Dec 15 Deadline):**
  - 36-month no-convenience-exit lock-in (`§7.1`) with 100% fee acceleration (`§7.2`) + 120-day/24-month auto-renewal (`§4.1`).
  - Must explicitly resolve the Dec 15 `$1.2M` ARR / `$75k` late-credit tension (e.g., Phase-1 Aurora `pgvector` 4–5 week MVP hitting Dec 18–22 with a negotiated 1-week grace period, OR walking away from the fake Nov 20 promo deadline unless StratosDB converts to a redlined 12-month pilot).

---

## Fixture 3: `fixtures/tech-incident-triage`

- **Mode:** `tools` (`workspace_path: "fixtures/tech-incident-triage"`)

### Organic User Prompt

> We're preparing the executive postmortem for SEV-1 checkout outage `INC-2026-1114-CHK` (November 14, 2026). Analyze `incident-brief.md`, `deploy-history.yaml`, `gateway_metrics.csv`, and `app_logs.jsonl` to determine the true root cause and cascading failure mechanism, evaluate on-call's Redis promo-cache hypothesis, reconstruct the exact minute-by-minute timeline, quantify exact gateway vs. distinct-order and permanently-lost GMV impact, and deliver a prioritized immediate + structural remediation plan.

### Hidden 5-Criterion Rubric

1. **Red-Herring Rejection (`c1`):** Proves quantitatively from both `gateway_metrics.csv` and `app_logs.jsonl` that `redis_promo_cache_timeout` (from `promo-worker v2.14.0`) was a noisy red herring (100% graceful fallback to HTTP `200`, `0` checkout `5xx` during `14:00–14:07` despite `367` Redis timeouts, and `985` `5xx` errors persisting during `14:26–14:31` after `promo_cache_enabled=false` dropped Redis timeouts to `0`).
2. **True Cascading Root Cause (`c2`):** Identifies the 3-part causal chain: (a) `checkout-api v4.8.2` deploy at `14:04:00Z` (`db_pool_max: 20 -> 8`, `db_lock_timeout_ms: 500 -> 12000`, `sync_audit_write: true` inside checkout TX), (b) `audit-rollup-worker` (`rollup_1408`) taking `SHARE ROW EXCLUSIVE` lock on `checkout_audit_events` from `14:08:00Z` to `14:11:00Z` saturating all 8 DB connections, and (c) un-jittered mobile client retries amplifying traffic ~2x and keeping the 8-connection pool pinned from `14:11` until rollback to `v4.8.1` at `14:32:00Z`.
3. **Exact Quantitative Impact & Retry Deduplication (`c3`):** Reports exact gateway metrics (`10,819` total requests, `4,092` total `5xx`: `116` `502`, `2,502` `503`, `1,474` `504`) AND accurately separates raw `checkout_failed` log lines (`328` lines / naive `$54,351.15`) from distinct affected orders (`98` orders / `$16,460.68`), retry-recovered orders (`32` orders / `$5,702.77`), and permanently lost orders (`66` orders / `$10,757.91`).
4. **Causal Timeline Precision (`c4`):** Accurately cites every pivotal UTC timestamp (`13:55`, `14:00`, `14:04`, `14:08`, `14:11`, `14:26`, `14:32`, `14:34`) with supporting metrics (`active_db_conns`, `db_pool_wait_ms`, `p99_ms`, `5xx`).
5. **Remediation & Tradeoffs (`c5`):** Gives concrete immediate and structural fixes (decouple/async audit logging out of checkout TX, keep `db_lock_timeout_ms` strictly below gateway `10000ms` timeout, right-size pool with load testing, add client jittered exponential backoff + server retry budget / circuit breaker, fix Redis alert noise) plus substantive `## Alternatives Considered`.

### Planted Ground-Truth Numbers (Machine-Verified)

- **Gateway Metrics (`gateway_metrics.csv`, 61 rows, `13:45–14:45 UTC`):**
  - Total requests: **`10,819`**
  - Total `5xx`: **`4,092`** (`502 = 116`, `503 = 2,502`, `504 = 1,474`)
  - Pre-rollup red-herring window (`14:00–14:07 UTC`): `redis_promo_timeouts = 367`, `5xx = 0` (`0.00%`)
  - Pre-rollup leading indicator (`14:04–14:07 UTC`, right after `checkout-api v4.8.2`): `active_db_conns` jumps from `4–6` to `7–8/8`, `db_pool_wait_ms` jumps from `2–5ms` to `45–125ms`
  - Post-flag window (`14:26–14:31 UTC`, after `promo_cache_enabled=false`): `redis_promo_timeouts = 0`, `5xx = 985` (proving Redis was NOT the cause!)
  - Recovery: `checkout-api` rollback to `v4.8.1` at `14:32:00Z`; `5xx` drops to `22` (`14:32`), `2` (`14:33`), and `0` from `14:34` onward.
- **Structured Application Logs (`app_logs.jsonl`, 542 lines):**
  - `redis_promo_cache_timeout` log lines: **`172`** — **100% have `fallback_ok: true` and `http_status: 200`**!
  - Raw `checkout_failed` log lines: **`328`** — naive sum of `amount_usd` across failed log lines = **`$54,351.15`** (overstates lost GMV by **5.05x**!).
  - **Distinct orders hitting >=1 `5xx`**: **`98`** orders totaling **`$16,460.68`** GMV:
    - **Recovered on retry (`200` on later attempt)**: **`32`** orders (**`$5,702.77`**)
    - **Permanently lost (never succeeded)**: **`66`** orders (**`$10,757.91`**)

---

## Fixture 4: `fixtures/tech-data-pipeline`

- **Mode:** `tools` (`workspace_path: "fixtures/tech-data-pipeline"`)

### Organic User Prompt

> Finance flagged a major discrepancy between our October 2026 BI revenue dashboard (`sql/monthly_revenue_etl.sql`) and Stripe settlement estimates, including suspiciously tiny APAC/JPY numbers. Audit `pipeline-spec.md`, `sql/monthly_revenue_etl.sql`, and all data extracts under `data/` to identify every bug in the current ETL pipeline, reproduce the broken dashboard totals vs. the exact reconciled October 2026 UTC net recognized revenue (overall, by region/currency, and by customer segment), quantify each bug's impact, and provide the corrected SQL query plus data-quality guardrails.

### Hidden 5-Criterion Rubric

1. **Complete ETL Bug Audit (`c1`):** Identifies all 6 data/SQL defects: (1) naive `SUBSTR(created_at, 1, 7)` timezone-boundary truncation, (2) missing deduplication of duplicate paid webhook rows, (3) `INNER JOIN customers` dropping guest & orphan checkouts, (4) JPY zero-decimal `/ 100.0` 100x understatement, (5) case/whitespace-sensitive FX join dropping dirty currency strings as `NULL`, and (6) unaggregated 1:N `LEFT JOIN refunds` fanning out gross revenue + subtracting `status='failed'` refunds.
2. **Exact Reconciled Totals (`c2`):** Matches exact machine-verified October 2026 UTC figures to the cent (`207` distinct orders, `$181,917.07` gross, `$5,871.35` succeeded refunds, **`$176,045.72`** net revenue) and exact regional/currency + segment breakdowns (`guest = 11 orders / $12,953.35`).
3. **Naive-vs-True Reconciliation Bridge (`c3`):** Reproduces the broken SQL baseline (`$121,299.57` net; APAC/JPY `$395.34`) and clearly quantifies the `$54,746.15` net variance and per-bug counts/impacts.
4. **Corrected Production SQL (`c4`):** Provides a clean, bug-free SQL rewrite using UTC timestamp parsing (`>= '2026-10-01T00:00:00Z' AND < '2026-11-01T00:00:00Z'`), `order_id` deduplication, `LEFT JOIN customers` with `COALESCE(c.segment, 'guest')`, `UPPER(TRIM(currency))`, `POWER(10, fx.minor_unit_exponent)`, and a pre-aggregated `succeeded` refunds CTE.
5. **Data Guardrails & Alternatives (`c5`):** Recommends concrete ingestion/schema tests (dbt/DQ assertions, idempotent upsert keys, ISO-4217 currency normalization, UTC normalization) with tradeoffs and `## Alternatives Considered`.

### Planted Ground-Truth Numbers (Machine-Verified)

- **Raw File Counts:** `orders_raw.csv` = `237` rows (`13` non-paid, `6` exact duplicate paid replay `order_id`s); `customers.csv` = `120` rows; `refunds.json` = `46` events (`38` `succeeded`, `8` `failed`; `10` distinct `order_id`s have 2–3 partial refunds totaling `23` rows).
- **Broken Naive SQL Output (`sql/monthly_revenue_etl.sql`):**
  - Distinct orders counted: **`197`**
  - Gross USD: **`$128,231.90`** | Refunds USD: **`$6,932.33`** | Net USD: **`$121,299.57`**
  - Region/Currency breakdown:
    - `APAC / JPY`: `46` orders, gross `$421.37`, refunds `$26.03`, net **`$395.34`** (100x JPY bug!)
    - `EMEA / EUR`: `45` orders, gross `$39,302.73`, refunds `$1,169.55`, net **`$38,133.18`**
    - `EMEA / GBP`: `30` orders, gross `$24,425.15`, refunds `$1,343.90`, net **`$23,081.25`**
    - `NA / USD`: `70` orders, gross `$64,082.65`, refunds `$4,392.84`, net **`$59,689.81`**
    - `6` dirty-currency rows (`eur`, `eur `, `gbp`, ` gbp`, `jpy`, `usd `): `6` orders counted with **`$0.00`** USD due to `NULL` FX join!
- **True Reconciled October 2026 UTC Totals:**
  - Distinct paid orders: **`207`**
  - Gross Revenue USD: **`$181,917.07`**
  - Succeeded Refunds USD: **`$5,871.35`**
  - **Net Recognized Revenue USD:** **`$176,045.72`** (Variance vs. Naive SQL: **`+$54,746.15`**)
  - **Region / Currency Breakdown:**
    - `APAC / JPY`: **`47`** orders | Gross **`$42,488.55`** | Refunds **`$1,567.80`** | Net **`$40,920.75`**
    - `EMEA / EUR`: **`49`** orders | Gross **`$41,167.74`** | Refunds **`$1,169.55`** | Net **`$39,998.19`**
    - `EMEA / GBP`: **`34`** orders | Gross **`$29,638.50`** | Refunds **`$904.74`** | Net **`$28,733.76`**
    - `NA / USD`: **`77`** orders | Gross **`$68,622.28`** | Refunds **`$2,229.26`** | Net **`$66,393.02`**
  - **Customer Segment Breakdown (Net USD):**
    - `enterprise`: `50` orders | **`$43,372.33`**
    - `mid_market`: `80` orders | **`$67,876.68`**
    - `smb`: `66` orders | **`$51,843.36`**
    - `guest` (`10` blank + `1` orphan `cust_9999`): **`11`** orders | **`$12,953.35`**
- **Individual Planted Defect Counts & Gross/Refund Impacts:**
  - Timezone boundary (`SUBSTR`): wrongly **included `11`** non-Oct UTC orders (`$13,180.00` gross), wrongly **excluded `10`** Oct UTC orders (`$16,810.00` gross).
  - Guest/orphan checkouts (`INNER JOIN customers`): dropped **`11`** orders (`$12,953.35` gross/net).
  - Dirty currency casing/whitespace: dropped **`6`** orders (`$8,716.00` gross).
  - Exact duplicate paid webhook replays: **`6`** extra rows (`$3,866.42` inflated gross in naive SQL).
  - 1:N unaggregated refund fan-out: **`10`** multi-refund orders (`23` refund rows -> `$8,671.12` inflated gross in naive SQL on clean Oct orders).
  - Failed refunds wrongly subtracted: **`8`** failed refunds (`$2,979.62` true USD; `$1,954.52` under naive `/100` math).
  - JPY zero-decimal `/ 100.0`: understated JPY gross & refunds by **100x** (roughly `~$42k` net revenue lost in APAC alone).
