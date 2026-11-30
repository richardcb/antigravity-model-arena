-- Helios Commerce — Monthly Net Recognized Revenue ETL (v2.3)
-- Runs nightly against raw extracts: orders_raw, customers, refunds, fx_rates

WITH oct_orders AS (
    SELECT
        o.order_id,
        o.customer_id,
        o.region,
        o.channel,
        o.currency,
        o.amount_minor,
        o.created_at,
        c.segment
    FROM orders_raw o
    INNER JOIN customers c
        ON o.customer_id = c.customer_id
    WHERE o.status = 'paid'
      AND SUBSTR(o.created_at, 1, 7) = '2026-10'
),
joined_revenue AS (
    SELECT
        o.order_id,
        o.region,
        o.channel,
        o.segment,
        o.currency,
        (o.amount_minor / 100.0) * fx.usd_per_unit AS gross_usd,
        COALESCE((r.refund_amount_minor / 100.0) * fx.usd_per_unit, 0.0) AS refund_usd
    FROM oct_orders o
    LEFT JOIN fx_rates fx
        ON o.currency = fx.currency
    LEFT JOIN refunds r
        ON o.order_id = r.order_id
)
SELECT
    region,
    currency,
    COUNT(DISTINCT order_id) AS order_count,
    ROUND(SUM(gross_usd), 2) AS gross_revenue_usd,
    ROUND(SUM(refund_usd), 2) AS total_refunds_usd,
    ROUND(SUM(gross_usd - refund_usd), 2) AS net_revenue_usd
FROM joined_revenue
GROUP BY region, currency
ORDER BY region, currency;
