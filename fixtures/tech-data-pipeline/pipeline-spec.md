# Monthly Revenue Reconciliation Spec — Helios Commerce (October 2026)

**Owner:** Data Engineering & Revenue Operations  
**Period Under Review:** October 2026 (UTC)  
**Trigger:** Finance's Stripe settlement report estimates October 2026 net recognized revenue is roughly `$170k–$180k USD`, whereas our BI dashboard (`sql/monthly_revenue_etl.sql`) reports only `~$121k USD` and shows suspiciously tiny APAC/JPY revenue (`~$395`).

## Accounting & Data Rules (Authoritative)

1. **Reporting Window (UTC):** Include orders whose `created_at` timestamp falls strictly within October 2026 UTC:
   `2026-10-01T00:00:00Z <= created_at < 2026-11-01T00:00:00Z`.
   Note that upstream checkout services emit ISO-8601 timestamps with local offsets (`Z`, `-07:00`, `+09:00`).
2. **Order Status & Deduplication:** Recognize only `status = 'paid'` orders (exclude `pending` and `cancelled`). Upstream webhook ingestion occasionally writes duplicate rows for the same `order_id` (both exact `paid` replays and `pending` + `paid` pairs); each distinct paid `order_id` must be counted **once**.
3. **Guest Checkouts:** Orders where `customer_id` is empty/null (or absent from `data/customers.csv`) are valid guest checkouts and **must be included** under segment `guest`.
4. **Currency Minor Units & FX Conversion:**
   - Convert `amount_minor` to major currency units using `minor_unit_exponent` in `data/fx_rates.json`: `USD`, `EUR`, `GBP` divide by `100`; **`JPY` is zero-decimal (divide by `1`)**.
   - Normalize currency codes (trim whitespace and uppercase) before joining `data/fx_rates.json` (`usd_per_unit`).
5. **Refund Attribution (Accrual Matching):**
   - Subtract refunds from `data/refunds.json` where `status = 'succeeded'` (ignore `status = 'failed'`), matched to eligible October 2026 UTC paid orders.
   - An order may have **multiple partial refunds** (e.g., shipping refund + item refund); refunds must be aggregated per `order_id` before joining so gross order revenue is never double-counted.
   - Convert `refund_amount_minor` using the same currency minor-unit and FX rules.

## Files in This Folder

- `sql/monthly_revenue_etl.sql` — Current production ETL SQL powering the BI dashboard.
- `data/orders_raw.csv` — Raw ingested order rows spanning late September through early November 2026.
- `data/customers.csv` — Registered customer dimension table.
- `data/refunds.json` — Raw refund events linked to `order_id`.
- `data/fx_rates.json` — Official October 2026 FX rates (`usd_per_unit`) and `minor_unit_exponent`.
