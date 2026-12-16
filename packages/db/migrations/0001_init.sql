-- Archway Convert — PostgreSQL 18 initial schema with mandatory FORCE ROW LEVEL SECURITY.
-- Every table inside schema `convert` is strictly tenant-isolated via app.current_tenant_id.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'convert_app') THEN
    CREATE ROLE convert_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION;
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS convert;

-- 1. Tenants (aligned with @archwayai/host-kit TenantKey)
CREATE TABLE convert.tenants (
  tenant_id      UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_key     TEXT NOT NULL UNIQUE,
  host           TEXT NOT NULL CHECK (host IN ('shopify', 'commerce')),
  deployment     TEXT NOT NULL,
  shop_id        TEXT,
  client_id      TEXT,
  display_name   TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'uninstalled')),
  config_version INTEGER NOT NULL DEFAULT 0 CHECK (config_version >= 0),
  config_digest  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Host connections (non-secret connection metadata; secrets live in dedicated custody/slot refs)
CREATE TABLE convert.host_connections (
  connection_id              UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id                  UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  host                       TEXT NOT NULL CHECK (host IN ('shopify', 'commerce')),
  deployment                 TEXT NOT NULL,
  shop_domain                TEXT,
  api_version                TEXT NOT NULL,
  scopes                     TEXT[] NOT NULL DEFAULT '{}',
  secret_slot_ref            TEXT,
  webhook_secret_slot_ref    TEXT,
  checkout_block_provider_id TEXT,
  status                     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'disconnected')),
  installed_at               TIMESTAMPTZ,
  uninstalled_at             TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, host, deployment)
);

CREATE INDEX idx_convert_host_connections_tenant ON convert.host_connections (tenant_id);

-- 3. Rulesets (versioned deterministic JSON AST)
CREATE TABLE convert.rulesets (
  ruleset_id      UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  key             TEXT NOT NULL,
  name            TEXT NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  enabled         BOOLEAN NOT NULL DEFAULT true,
  definition_json JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key)
);

CREATE INDEX idx_convert_rulesets_tenant_enabled ON convert.rulesets (tenant_id, enabled);

-- 4. Blocks (Checkout / Thank-You / Order-Status / Cart / Post-Purchase slot bindings)
-- Enforces PCI surface isolation: Checkout / Thank-You / Order-Status accept ONLY declarative CHECKOUTBLOCKS1 types.
CREATE TABLE convert.blocks (
  block_id      UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  key           TEXT NOT NULL,
  surface       TEXT NOT NULL CHECK (surface IN ('checkout', 'thank_you', 'order_status', 'cart', 'post_purchase')),
  slot          TEXT NOT NULL,
  block_type    TEXT NOT NULL CHECK (block_type IN (
    'upsell_offer',
    'callout_banner',
    'survey_card',
    'control_holdout',
    'smart_cart_progress_bar',
    'smart_cart_cross_sell',
    'smart_cart_addon',
    'post_purchase_funnel'
  )),
  ruleset_key   TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  enabled       BOOLEAN NOT NULL DEFAULT true,
  config_json   JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key),
  CHECK (
    (surface IN ('checkout', 'thank_you', 'order_status')
      AND block_type IN ('upsell_offer', 'callout_banner', 'survey_card', 'control_holdout'))
    OR (surface = 'cart'
      AND block_type IN ('smart_cart_progress_bar', 'smart_cart_cross_sell', 'smart_cart_addon'))
    OR (surface = 'post_purchase'
      AND block_type = 'post_purchase_funnel')
  )
);

CREATE INDEX idx_convert_blocks_tenant_surface_slot
  ON convert.blocks (tenant_id, surface, slot, display_order);

-- 5. Experiments (deterministic HMAC A/B tests with control_holdout support)
CREATE TABLE convert.experiments (
  experiment_id      UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id          UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  key                TEXT NOT NULL,
  name               TEXT NOT NULL,
  surface            TEXT NOT NULL CHECK (surface IN ('checkout', 'thank_you', 'order_status', 'cart', 'post_purchase', 'landing_page')),
  slot               TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'concluded', 'archived')),
  variants_json      JSONB NOT NULL,
  winner_variant_key TEXT,
  started_at         TIMESTAMPTZ,
  ended_at           TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key),
  UNIQUE (tenant_id, experiment_id)
);

CREATE INDEX idx_convert_experiments_tenant_status ON convert.experiments (tenant_id, status);

-- 6. Experiment exposures (hashed tokens only — zero PII).
-- Tenant-scoped composite FK prevents cross-tenant existence oracle and cross-tenant cascade;
-- column-specific ON DELETE SET NULL preserves historical attribution if an experiment config is removed.
CREATE TABLE convert.experiment_exposures (
  exposure_id              UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id                UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  experiment_id            UUID,
  experiment_key           TEXT NOT NULL,
  variant_key              TEXT NOT NULL,
  is_holdout               BOOLEAN NOT NULL DEFAULT false,
  subject_token_hash       TEXT NOT NULL,
  cart_token_hash          TEXT,
  order_id                 TEXT,
  slot                     TEXT NOT NULL,
  currency_code            TEXT,
  subtotal_cents           BIGINT CHECK (subtotal_cents IS NULL OR subtotal_cents >= 0),
  converted_at             TIMESTAMPTZ,
  attributed_revenue_cents BIGINT CHECK (attributed_revenue_cents IS NULL OR attributed_revenue_cents >= 0),
  exposed_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, experiment_key, subject_token_hash),
  FOREIGN KEY (tenant_id, experiment_id)
    REFERENCES convert.experiments(tenant_id, experiment_id)
    ON DELETE SET NULL (experiment_id)
);

CREATE INDEX idx_convert_exposures_tenant_order
  ON convert.experiment_exposures (tenant_id, order_id)
  WHERE order_id IS NOT NULL;

-- 7. Daily events & lift rollup
CREATE TABLE convert.events_rollup_daily (
  tenant_id                 UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  rollup_date               DATE NOT NULL,
  surface                   TEXT NOT NULL,
  slot                      TEXT NOT NULL,
  block_key                 TEXT NOT NULL DEFAULT '',
  experiment_key            TEXT NOT NULL DEFAULT '',
  variant_key               TEXT NOT NULL DEFAULT '',
  currency_code             TEXT NOT NULL DEFAULT 'USD',
  impressions               BIGINT NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  interactions              BIGINT NOT NULL DEFAULT 0 CHECK (interactions >= 0),
  accepts                   BIGINT NOT NULL DEFAULT 0 CHECK (accepts >= 0),
  orders_count              BIGINT NOT NULL DEFAULT 0 CHECK (orders_count >= 0),
  attributed_revenue_cents  BIGINT NOT NULL DEFAULT 0 CHECK (attributed_revenue_cents >= 0),
  incremental_revenue_cents BIGINT NOT NULL DEFAULT 0,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code)
);

-- 8. Shoppable CRO landing pages (composes @archwayai/cms-core & @archwayai/mdx-blocks)
-- Slug uniqueness is DEFERRABLE INITIALLY DEFERRED so transactional slug swaps succeed cleanly.
CREATE TABLE convert.landing_pages (
  landing_page_id     UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id           UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  key                 TEXT NOT NULL,
  slug                TEXT NOT NULL,
  title               TEXT NOT NULL,
  cms_document_ref    TEXT NOT NULL,
  mdx_blocks_ref      TEXT,
  ruleset_key         TEXT,
  experiment_key      TEXT,
  offer_bindings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  targeting_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled             BOOLEAN NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key),
  UNIQUE (tenant_id, slug) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX idx_convert_landing_pages_tenant_enabled ON convert.landing_pages (tenant_id, enabled);

-- 9. Thank-You attribution survey questions (Fairing parity)
CREATE TABLE convert.survey_questions (
  survey_id                UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id                UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  key                      TEXT NOT NULL,
  slot                     TEXT NOT NULL DEFAULT 'thank_you_after_details',
  prompt                   TEXT NOT NULL,
  options_json             JSONB NOT NULL,
  randomize_options        BOOLEAN NOT NULL DEFAULT true,
  allow_other              BOOLEAN NOT NULL DEFAULT true,
  other_label              TEXT,
  skip_returning_customers BOOLEAN NOT NULL DEFAULT true,
  metafield_namespace      TEXT NOT NULL DEFAULT 'archway_convert',
  metafield_key            TEXT NOT NULL DEFAULT 'attribution_source',
  enabled                  BOOLEAN NOT NULL DEFAULT true,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key),
  UNIQUE (tenant_id, survey_id)
);

-- 10. Order-keyed survey responses.
-- Tenant-scoped composite FK + column-specific ON DELETE SET NULL preserves historical order responses
-- even if a merchant removes or renames the survey definition in convert-profile.json.
CREATE TABLE convert.survey_responses (
  response_id          UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id            UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  survey_id            UUID,
  survey_key           TEXT NOT NULL,
  order_id             TEXT NOT NULL,
  selected_option_key  TEXT NOT NULL,
  other_text           TEXT,
  metafield_written_at TIMESTAMPTZ,
  submitted_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, survey_key, order_id),
  FOREIGN KEY (tenant_id, survey_id)
    REFERENCES convert.survey_questions(tenant_id, survey_id)
    ON DELETE SET NULL (survey_id)
);

CREATE INDEX idx_convert_survey_responses_tenant_submitted
  ON convert.survey_responses (tenant_id, submitted_at DESC);

-- 11. Co-purchase edges incrementally updated from orders/create webhooks
CREATE TABLE convert.copurchase_edges (
  tenant_id          UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  source_product_id  TEXT NOT NULL,
  target_product_id  TEXT NOT NULL,
  target_variant_id  TEXT NOT NULL,
  cooccurrence_count INTEGER NOT NULL DEFAULT 0 CHECK (cooccurrence_count >= 0),
  support            DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (support >= 0 AND support <= 1),
  confidence         DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (confidence >= 0 AND confidence <= 1),
  lift               DOUBLE PRECISION NOT NULL DEFAULT 1 CHECK (lift >= 0),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source_product_id, target_variant_id)
);

CREATE INDEX idx_convert_copurchase_lookup
  ON convert.copurchase_edges (tenant_id, source_product_id, confidence DESC, cooccurrence_count DESC);

-- 12. Append-only Config-as-Code apply audit log (zero secrets or PII)
CREATE TABLE convert.config_audit_log (
  audit_id       UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  from_version   INTEGER NOT NULL CHECK (from_version >= 0),
  to_version     INTEGER NOT NULL CHECK (to_version >= 0),
  profile_digest TEXT NOT NULL,
  actor          TEXT NOT NULL,
  summary_json   JSONB NOT NULL,
  applied_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_convert_config_audit_tenant_applied
  ON convert.config_audit_log (tenant_id, applied_at DESC);

-- Least-privilege grants for the runtime application role.
GRANT USAGE ON SCHEMA convert TO convert_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA convert TO convert_app;
REVOKE UPDATE, DELETE ON convert.config_audit_log FROM convert_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA convert
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO convert_app;

-- Mandatory ENABLE + FORCE ROW LEVEL SECURITY across every table in `convert`.
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'tenants',
      'host_connections',
      'rulesets',
      'blocks',
      'experiments',
      'experiment_exposures',
      'events_rollup_daily',
      'landing_pages',
      'survey_questions',
      'survey_responses',
      'copurchase_edges',
      'config_audit_log'
    ])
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
