# StratosDB Cloud — Enterprise Order Form, Pricing Addendum & SLA Schedule

**Order Form ID:** `STR-2026-8841`  
**Customer:** Meridian HealthTech, Inc.  
**Initial Subscription Term:** 36 Months (December 1, 2026 – November 30, 2029)

---

## §2. Included Capacity & Entitlements (Enterprise Base Tier)

- **§2.1 Base Entitlements:** Includes up to **40,000,000 queries per calendar month** and **25 TB-hours per calendar month** of managed index storage/compute across up to 2 production clusters.
- **§2.2 Security Tiering:** Enterprise Base includes TLS 1.3 in transit, StratosDB-managed AES-256 encryption at rest, and SAML SSO. Customer-Managed Encryption Keys (CMEK / AWS KMS BYOK), PrivateLink dedicated endpoints, and audit-log SIEM streaming require the **Enterprise+ Security Pack** (`§3.5`).

## §3. Fees, Promotional Discount & Usage Overages

- **§3.1 List Base Platform Fee:** `$300,000` per contract year, billed annually in advance.
- **§3.2 Promotional Launch Discount (Year 1 Only):** Provided Customer executes this Order Form on or before November 20, 2026, StratosDB grants a one-time **40% promotional discount on the Year-1 Base Platform Fee**, reducing Year-1 Base Platform Fee to **`$180,000`**. Promotional discounts do not apply to usage overages, add-on packs, or subsequent contract years.
- **§3.3 Years 2–3 Pricing & Annual Uplift:** Beginning on the first anniversary (Year 2), the promotional discount expires and the Base Platform Fee reverts to List Price (**`$300,000/yr`**). On the second anniversary (Year 3), the Base Platform Fee increases by **7%** to **`$321,000/yr`**.
- **§3.4 Metered Usage Overages (Billed Monthly in Arrears):**
  - Query volume exceeding 40,000,000 queries/month: **`$4.50` per 1,000,000 queries** (rounded up to nearest 1M).
  - Storage/compute exceeding 25 TB-hours/month: **`$350` per TB-hour/month**.
- **§3.5 Enterprise+ Security Pack (Optional Add-On):** **`$60,000/yr`** flat fee (not eligible for promotional discounts). Required for CMEK/BYOK, PrivateLink, and HIPAA BAA eligibility on production PHI clusters.

## §4. Term & Renewal

- **§4.1 Automatic Renewal:** Unless either party delivers written notice of non-renewal at least **120 calendar days** prior to the end of the Initial Subscription Term, this Agreement automatically renews for a **24-month Renewal Term** at then-current List Price plus up to 10% annual uplift.

## §5. Service Level Agreement (SLA Schedule)

- **§5.1 Uptime Target:** StratosDB targets **99.99% Monthly Uptime Percentage** for production clusters.
- **§5.2 SLA Exclusions:** Monthly Uptime Percentage excludes downtime resulting from:
  - `(a)` Force majeure or upstream cloud provider region-wide outages;
  - `(b)` **Scheduled Maintenance Windows of up to 4 hours per week** (up to ~17.3 hours/month) with 24 hours' notice;
  - `(c)` Customer query bursts exceeding 150% of included Base Entitlements (`60M queries/mo`);
  - `(d)` **Automated regional failover events lasting under 15 minutes** per incident.
- **§5.3 Service Credit Tiers:** If Monthly Uptime falls below 99.99% (after exclusions), Customer may claim a credit of 5% of monthly Base Platform Fee (99.9%–99.99%) or **10% maximum** (<99.9%), capped at **`$1,500/month`** in Year 1 (`$2,500/mo` Year 2).
- **§5.4 Sole and Exclusive Remedy:** Service credits under `§5.3` are Customer's **sole and exclusive remedy** for any availability failure; StratosDB disclaims all consequential damages and third-party customer SLA penalties.

## §6. Data Portability & Exit

- **§6.1 Raw Document Ownership:** Customer retains ownership of raw source records uploaded to StratosDB.
- **§6.3 Bulk Export & Index Lock-In:** Bulk data egress beyond 1 TB/month is billed at **`$0.18/GB`** and requires **60 days' advance written scheduling**. StratosDB's proprietary quantized HNSW index artifacts and learned reranking weights are StratosDB IP and are **not exportable**; exiting customers must re-embed and re-index raw documents externally.

## §7. Termination

- **§7.1 No Termination for Convenience:** Customer may not terminate this Order Form for convenience during the 36-month Initial Subscription Term.
- **§7.2 Acceleration on Early Exit:** Any early termination by Customer (other than uncured material breach by StratosDB after a 60-day cure period) triggers immediate payment of **100% of remaining committed Base Platform Fees** for the balance of the 36-month term.

## §8. Liability, HIPAA & Telemetry Rights (Standard MSA Reference)

- **§8.2 Limitation of Liability:** StratosDB's aggregate liability for all claims under this Agreement—including data security or confidentiality breaches—is capped at **3 months of Base Platform Fees paid prior to the claim** (`$45,000` in Year 1).
- **§8.4 Service Telemetry & Model Improvement:** StratosDB may collect and retain anonymized query embeddings, search latency traces, and query-result interaction payloads to train and optimize StratosDB's shared query-routing and reranking models, unless superseded by a mutually executed Zero-Retention Addendum.
