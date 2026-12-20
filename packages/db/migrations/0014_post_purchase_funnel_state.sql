-- Server-side post-purchase funnel state: one row per (tenant, Shopify purchase reference). The API persists the
-- active funnel, step and step start here so a buyer can neither reset a countdown nor skip, switch or replay steps.
CREATE TABLE IF NOT EXISTS convert.post_purchase_funnel_state (
  tenant_id            UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  reference_id         TEXT NOT NULL,
  funnel_key           TEXT NOT NULL,
  current_step_key     TEXT NOT NULL,
  step_started_at      TIMESTAMPTZ NOT NULL,
  step_history         JSONB NOT NULL DEFAULT '[]'::jsonb,
  accepted_variant_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  signed_steps         INTEGER NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reference_id),
  CONSTRAINT post_purchase_funnel_state_history_array CHECK (jsonb_typeof(step_history) = 'array'),
  CONSTRAINT post_purchase_funnel_state_accepted_array
    CHECK (jsonb_typeof(accepted_variant_ids) = 'array'),
  CONSTRAINT post_purchase_funnel_state_signed_steps CHECK (signed_steps >= 0)
);

ALTER TABLE convert.post_purchase_funnel_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.post_purchase_funnel_state FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.post_purchase_funnel_state;
CREATE POLICY tenant_isolation ON convert.post_purchase_funnel_state
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON convert.post_purchase_funnel_state TO convert_app;
