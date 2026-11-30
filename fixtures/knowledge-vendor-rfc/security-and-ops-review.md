# Security, Telemetry & Build-Alternative Engineering Review

**Authors:** Staff Security Engineer & Principal Platform Engineer  
**Date:** November 15, 2026

## 1. Verified Meridian Clinical Search Traffic Projections

Production telemetry from our Clinical Search v1 pilot and contracted ramp schedules for the 3 anchor hospital systems plus Q1–Q3 pipeline show the following **monthly average** workloads:

| Contract Year | Avg Queries / Month | Avg Index Storage+Compute | Peak Burst Queries / Mo |
| --- | --- | --- | --- |
| **Year 1 (2027)** | **68M queries/mo** | 18 TB-hours/mo | 85M queries/mo |
| **Year 2 (2028)** | **95M queries/mo** | 24 TB-hours/mo | 120M queries/mo |
| **Year 3 (2029)** | **130M queries/mo** | 32 TB-hours/mo | 165M queries/mo |

> **Critical Finding:** Meridian exceeds StratosDB's `40M queries/mo` Base Entitlement (`§2.1`) on **Day 1** by `28M queries/mo` (and exceeds `§5.2(c)`'s `60M queries/mo` SLA burst void threshold every single month of the contract!).

## 2. StratosDB Security & Compliance Gaps

1. **No SOC 2 Type II Yet:** StratosDB only holds a **SOC 2 Type I** point-in-time report (dated August 2026). Their SOC 2 Type II audit observation period does not close until **Q2 2027**. Two of our three anchor hospital systems require **SOC 2 Type II** for any net-new PHI sub-processor (or formal CISO risk exception with a hard 6-month remediation deadline).
2. **CMEK & PrivateLink Gated Behind `$60k/yr` Enterprise+ Pack (`§2.2`, `§3.5`):** Enterprise Base stores ePHI using vendor-managed keys over public TLS endpoints, which fails our CISO security baseline. Enterprise+ (`+$60,000/yr`) is mandatory for production PHI.
3. **Exit / Re-Indexing Friction (`§6.3`):** Our raw corpus is projected to reach ~18 TB by Year 3. Exporting at `$0.18/GB` (~18,000 GB) adds `~$3,240` direct egress plus ~$18,000–$25,000 in GPU re-embedding/re-indexing compute and 60 days of parallel dual-run spend (~`$140k` overlap in Year 3) because StratosDB's HNSW index artifacts are non-exportable.

## 3. Build Alternative: Self-Hosted AWS Aurora PostgreSQL + `pgvector` (HNSW)

We benchmarked our clinical search corpus (45M document chunks, 1536-dim embeddings, hybrid BM25 + vector filtering) on **AWS Aurora PostgreSQL 16 + `pgvector` 0.8 (HNSW + `pg_search`)** inside our existing HIPAA-covered AWS VPC:

- **Latency & Recall:** p95 = `48ms`, p99 = `82ms` at 98.4% recall@10 (meets our `<100ms` p99 clinical SLA; StratosDB benchmarked at `34ms` p95 / `61ms` p99).
- **Compliance:** Immediately inherits Meridian's **existing AWS HIPAA BAA, SOC 2 Type II boundary, AWS KMS CMEK, and VPC PrivateLink** — zero new sub-processor risk or legal redlines.
- **3-Year Cost Estimate:**
  - **Year 1:** `$144,000` AWS infra + `$280,000` engineering (1.4 FTE build & migration) = **`$424,000`**
  - **Year 2:** `$180,000` AWS infra + `$100,000` engineering (0.5 FTE ops/tuning) = **`$280,000`**
  - **Year 3:** `$228,000` AWS infra + `$100,000` engineering (0.5 FTE ops/tuning) = **`$328,000`**
  - **3-Year Total Build TCO:** **`$1,032,000`**
- **Schedule Reality:**
  - Full production GA on Aurora + `pgvector` takes **10–12 weeks** (late Jan / early Feb 2027), which **misses the Dec 15 anchor-hospital deadline by ~6 weeks** (`$75,000` contractual late-delivery credit across the 3 anchor hospitals; risk of pushing `$1.2M` ARR recognition from Q4 2026 into Q1 2027).
  - **De-risked Hybrid Bridge Option:** We *can* ship a **minimum-viable Phase-1 Clinical Search on Aurora + `pgvector`** for the 3 anchor hospitals (~12M queries/mo initial cohort, single-region + read replica) in **4–5 weeks** (hitting **Dec 18–22**, requiring a 1-week negotiated grace period with hospitals to waive the `$75k` credit) OR sign a **1-year capped StratosDB pilot** *only if* StratosDB accepts all legal redlines + flat-rate query tiering + SOC 2 Type II break clause.
