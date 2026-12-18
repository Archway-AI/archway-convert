-- The backfill below must see every tenant's rows across FORCE ROW LEVEL SECURITY. Setting row_security = off
-- needs SUPERUSER or BYPASSRLS, so a restricted role fails loudly here instead of silently skipping rows.
SET LOCAL row_security = off;

-- The tenant a transaction is scoped to (set by withTenantTransaction); NULL when unset, so a policy matches nothing.
-- Same expression the inline policies of earlier migrations use.
CREATE OR REPLACE FUNCTION convert.current_tenant_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
$$;
GRANT EXECUTE ON FUNCTION convert.current_tenant_id() TO convert_app;

-- O(1) per-tenant order total and the fixed co-purchase full-refresh schedule. Replaces count(*) over
-- order_receipts on the orders/create hot path.
CREATE TABLE IF NOT EXISTS convert.tenant_order_counters (
  tenant_id UUID PRIMARY KEY REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  order_count BIGINT NOT NULL DEFAULT 0 CHECK (order_count >= 0),
  next_copurchase_refresh_at_order BIGINT NOT NULL DEFAULT 100 CHECK (next_copurchase_refresh_at_order >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE convert.tenant_order_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.tenant_order_counters FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.tenant_order_counters;
CREATE POLICY tenant_isolation ON convert.tenant_order_counters
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON convert.tenant_order_counters TO convert_app;

-- Block concurrent legacy writers between the count and the commit so no order slips past the backfill.
LOCK TABLE convert.order_receipts IN SHARE MODE;

-- Next full refresh follows convert's schedule: every order through 100, then every max(100, floor(N / 100)) orders.
INSERT INTO convert.tenant_order_counters (tenant_id, order_count, next_copurchase_refresh_at_order)
SELECT t.tenant_id,
       coalesce(r.n, 0),
       CASE
         WHEN coalesce(r.n, 0) < 100 THEN 100
         ELSE r.n + greatest(100, r.n / 100)
       END
  FROM convert.tenants t
  LEFT JOIN (
    SELECT tenant_id, count(*)::bigint AS n FROM convert.order_receipts GROUP BY tenant_id
  ) r ON r.tenant_id = t.tenant_id
ON CONFLICT (tenant_id) DO NOTHING;

-- Unconverted exposures by cart token: the orders/create attribution lookup.
-- Distinct from migration 0002's idx_convert_exposures_unconverted_cart (tenant_id, experiment_key, cart_token_hash),
-- which IF NOT EXISTS would otherwise leave in place under the same name.
CREATE INDEX IF NOT EXISTS idx_convert_exposures_unconverted_cart_only
  ON convert.experiment_exposures (tenant_id, cart_token_hash)
  WHERE converted_at IS NULL AND cart_token_hash IS NOT NULL;

-- Keep overviewData an index-only scan now that it also reads the attributed currency and unit flag.
DROP INDEX IF EXISTS convert.idx_experiment_exposures_tenant_exp_cover;
CREATE INDEX IF NOT EXISTS idx_experiment_exposures_tenant_exp_cover
  ON convert.experiment_exposures (tenant_id, experiment_id, exposed_at DESC)
  INCLUDE (variant_key, converted_at, attributed_revenue_cents, currency_code, experiment_key,
           attributed_currency_code, monetary_unit_verified);
