-- Archway Convert C2 — additive webhook receipt, co-purchase count, and attribution columns.
-- Strictly additive: 0001_init.sql is unchanged. Every new table enforces ENABLE + FORCE ROW LEVEL SECURITY.

-- 13. One row per processed orders/create delivery. The primary key makes duplicate webhook deliveries
-- a no-op inside the same transaction that updates co-purchase counts and experiment attribution.
-- Holds product/variant identifiers only (zero PII) so the co-purchase matrix can be rebuilt from receipts.
CREATE TABLE convert.order_receipts (
  tenant_id      UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  order_id       TEXT NOT NULL,
  lines_json     JSONB NOT NULL CHECK (jsonb_typeof(lines_json) = 'array'),
  subtotal_cents BIGINT NOT NULL CHECK (subtotal_cents >= 0),
  currency_code  TEXT NOT NULL,
  ordered_at     TIMESTAMPTZ NOT NULL,
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, order_id)
);

-- 14. Orders containing each source product: the denominator of co-purchase confidence.
CREATE TABLE convert.copurchase_product_counts (
  tenant_id   UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  product_id  TEXT NOT NULL,
  order_count BIGINT NOT NULL DEFAULT 0 CHECK (order_count >= 0),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, product_id)
);

-- 15. Orders containing each target variant: the target term of co-purchase lift, because edges point at variants.
CREATE TABLE convert.copurchase_variant_counts (
  tenant_id   UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  variant_id  TEXT NOT NULL,
  order_count BIGINT NOT NULL DEFAULT 0 CHECK (order_count >= 0),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, variant_id)
);

-- Receipts are append-only for the runtime role.
GRANT SELECT, INSERT ON convert.order_receipts TO convert_app;
REVOKE UPDATE, DELETE ON convert.order_receipts FROM convert_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON convert.copurchase_product_counts TO convert_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON convert.copurchase_variant_counts TO convert_app;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['order_receipts', 'copurchase_product_counts', 'copurchase_variant_counts'])
  LOOP
    EXECUTE format('ALTER TABLE convert.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE convert.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON convert.%I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      tbl || '_tenant_isolation',
      tbl
    );
  END LOOP;
END
$$;

-- Survey metafield delivery state. A row in `pending` or `pending_approval` is never re-sent; only `failed` retries.
ALTER TABLE convert.survey_responses
  ADD COLUMN metafield_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (metafield_status IN ('pending', 'pending_approval', 'written', 'failed')),
  ADD COLUMN approval_request_id TEXT;

UPDATE convert.survey_responses
SET metafield_status = 'written'
WHERE metafield_written_at IS NOT NULL;

-- The surface an exposure rendered on, so attribution never depends on the experiment row still existing.
ALTER TABLE convert.experiment_exposures ADD COLUMN surface TEXT;

-- orders/create attribution looks up unconverted exposures by cart token hash. PG18 skip scan covers lookups
-- that omit experiment_key.
CREATE INDEX idx_convert_exposures_unconverted_cart
  ON convert.experiment_exposures (tenant_id, experiment_key, cart_token_hash)
  WHERE converted_at IS NULL AND cart_token_hash IS NOT NULL;
