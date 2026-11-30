# General Counsel Redline Notes — StratosDB Order Form (`STR-2026-8841`)

**Reviewer:** Deputy General Counsel, Meridian HealthTech  
**Date:** November 14, 2026  
**Status:** **HOLD — DO NOT SIGN AS DRAFTED**

## Blocking Legal & Compliance Issues

1. **HIPAA BAA & Catastrophic Liability Cap Mismatch (`§3.5`, `§8.2`):**
   - Clinical Search v2 indexes clinical notes, discharge summaries, and patient encounter metadata (unambiguously **ePHI under HIPAA**).
   - Under `§3.5`, StratosDB will not execute a HIPAA BAA unless we purchase the **`$60,000/yr` Enterprise+ Security Pack** (omitted from VP Eng's `$180k` budget memo).
   - Even with a BAA, StratosDB's standard MSA `§8.2` caps total security/breach liability at **3 months of Base Fees (`$45,000` in Year 1)**. Meridian's enterprise hospital MSAs require Meridian to carry a **`$5,000,000` data-breach super-cap** (and our cyber insurer requires downstream PHI sub-processors to carry at least **`$3,000,000`–`$5,000,000`** super-cap or 3x annual fees minimum). Signing at `$45,000` leaves Meridian holding 99%+ of unindemnified HIPAA breach exposure.

2. **PHI Leakage Risk via Shared Model Training (`§8.4`):**
   - `§8.4` permits StratosDB to retain "anonymized query embeddings and query-result interaction payloads" for shared model training. Under HIPAA Safe Harbor, free-text clinical search queries frequently contain patient identifiers and cannot be treated as reliably de-identified without a strict **Zero-Retention / No-Training Addendum**. Signing without striking `§8.4` violates our three anchor hospital agreements (which expressly prohibit sub-processor model training on customer queries).

3. **Unprotected Hospital SLA Penalty Exposure (`§5.2`, `§5.3`, `§5.4`):**
   - Meridian's three anchor hospital contracts impose **`$25,000` cash SLA penalties per incident** for unplanned downtime exceeding 30 minutes (or monthly availability <99.95%), plus a **`$75,000` total late-delivery credit** if Clinical Search v2 misses December 15 GA.
   - StratosDB's "99.99% SLA" (`§5.1`) is illusory: `§5.2(b)` carves out up to **4 hours/week (~17.3 hrs/month)** of scheduled maintenance, `§5.2(c)` voids SLA protection whenever query bursts exceed **60M/mo** (our *average* baseline is already **68M/mo**!), and `§5.4` caps credits at **`$1,500/month`** as sole remedy.

4. **36-Month Lock-In & 24-Month Auto-Renewal Trap (`§4.1`, `§7.1`, `§7.2`):**
   - Zero termination-for-convenience rights (`§7.1`) with 100% fee acceleration (`§7.2`) plus an aggressive 120-day notice / 24-month auto-renewal (`§4.1`). If StratosDB misses SOC 2 Type II certification or degrades at scale, we are trapped for 3 years.

## Minimum Walk-Away Legal Redlines (If Renegotiating)

- Strike `§8.4` (mandatory Zero-Retention / No-Training clause covering queries, embeddings, and telemetry).
- Execute full HIPAA BAA + raise `§8.2` data-breach/HIPAA super-cap to at least `$3M` (target `$5M`).
- Replace 36-month lock-in with a **12-month initial term** (or 12-month opt-out / SOC 2 Type II milestone termination right with zero penalty) and replace `§4.1` with opt-in annual renewal (30–60 days notice).
- Fix `§5.2(b)–(c)` SLA exclusions (maintenance <= 30 min/mo off-peak, burst exclusion raised above contracted query tier) and add chronic-SLA termination right without acceleration penalty.
