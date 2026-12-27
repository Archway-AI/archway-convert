-- Wave 3B Phase 1 (Expand-Contract): Add canonical `workspace_id uuid` alongside
-- legacy `tenant_id uuid` across all 27 `convert.*` tables with bidirectional
-- conflict-rejecting sync triggers, exact-UUID backfill, validated NOT NULL and
-- equality constraints, matching foreign keys, and parallel Phase-2-ready indexes.
--
-- Binding Astra 6.3 Expand-Contract rules enforced here:
-- 1. Migrations 0001..0023 remain frozen (checksums enforced by packages/db/src/migrate.ts).
-- 2. ZERO new UUIDs are generated for existing rows — `workspace_id` equals the exact
--    existing `tenant_id` UUID so Rust `convert-kernel` experiment bucketing
--    (`crates/convert-kernel/src/experiments.rs`) and Shopify order receipt deduplication
--    (`convert.order_receipts`) remain 100% invariant.
-- 3. `tenant_id` columns, primary keys, unique constraints, and `ON CONFLICT (tenant_id, ...)`
--    targets remain intact throughout Phase 1 for zero-downtime rolling deploys.
-- 4. All 30 RLS policies retain their single authoritative tenant predicate
--    (`tenant_id = (SELECT public.archway_tenant_id())`) — ZERO permissive `OR` policies.
-- 5. `public.workflow_runs`, `public.workflow_steps`, and `public.workflow_signals`
--    (which already carry `workspace_id text` from `0015_security_wave_s4.sql`) are untouched.

SET LOCAL lock_timeout = '5s';

-- Backfill must visit every tenant's rows across FORCE ROW LEVEL SECURITY. Setting
-- row_security = off requires SUPERUSER or BYPASSRLS, so a restricted role fails loudly
-- here instead of silently skipping rows.
SET LOCAL row_security = off;

-- 1. Reusable bidirectional conflict-rejecting sync trigger function ------------------------------
--    Every type and function call is pg_catalog-qualified so `pg_temp` can never shadow
--    names even under `SET search_path = pg_catalog`.

CREATE OR REPLACE FUNCTION convert.sync_tenant_workspace_id()
RETURNS pg_catalog.trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  v_generated pg_catalog.uuid;
  v_tenant_changed pg_catalog.bool;
  v_workspace_changed pg_catalog.bool;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NULL THEN
      NEW.workspace_id := NEW.tenant_id;
    ELSIF NEW.workspace_id IS NOT NULL AND NEW.tenant_id IS NULL THEN
      NEW.tenant_id := NEW.workspace_id;
    ELSIF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NOT NULL THEN
      IF NEW.tenant_id <> NEW.workspace_id THEN
        RAISE EXCEPTION 'tenant_id and workspace_id must match'
          USING ERRCODE = '22023';
      END IF;
    ELSIF TG_TABLE_SCHEMA = 'convert' AND TG_TABLE_NAME = 'tenants' THEN
      v_generated := pg_catalog.uuidv7();
      NEW.tenant_id := v_generated;
      NEW.workspace_id := v_generated;
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  v_tenant_changed := NEW.tenant_id IS DISTINCT FROM OLD.tenant_id;
  v_workspace_changed := NEW.workspace_id IS DISTINCT FROM OLD.workspace_id;

  IF v_tenant_changed AND v_workspace_changed THEN
    IF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NOT NULL
       AND NEW.tenant_id <> NEW.workspace_id THEN
      RAISE EXCEPTION 'tenant_id and workspace_id must match'
        USING ERRCODE = '22023';
    END IF;
  ELSIF v_tenant_changed THEN
    NEW.workspace_id := NEW.tenant_id;
  ELSIF v_workspace_changed THEN
    IF OLD.workspace_id IS NULL AND NEW.tenant_id IS NOT NULL
       AND NEW.workspace_id IS NOT NULL AND NEW.tenant_id <> NEW.workspace_id THEN
      RAISE EXCEPTION 'tenant_id and workspace_id must match'
        USING ERRCODE = '22023';
    END IF;
    NEW.tenant_id := NEW.workspace_id;
  ELSE
    IF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NULL THEN
      NEW.workspace_id := NEW.tenant_id;
    ELSIF NEW.workspace_id IS NOT NULL AND NEW.tenant_id IS NULL THEN
      NEW.tenant_id := NEW.workspace_id;
    ELSIF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NOT NULL
          AND NEW.tenant_id <> NEW.workspace_id THEN
      RAISE EXCEPTION 'tenant_id and workspace_id must match'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION convert.sync_tenant_workspace_id() IS
  'Phase 1 expand-contract trigger keeping legacy tenant_id and canonical workspace_id identical on INSERT/UPDATE and rejecting disagreements with SQLSTATE 22023.';

GRANT EXECUTE ON FUNCTION convert.sync_tenant_workspace_id() TO convert_app;

-- 2. Expand all 27 convert.* tables, install sync triggers, backfill exact UUIDs,
--    and validate NOT NULL + equality constraints -------------------------------------------------
--    `convert.tenants` is processed first so child-table `mark_snapshot_changed` triggers
--    and new `workspace_id` foreign keys observe a fully populated parent row.
--    Dropping the column DEFAULT on `convert.tenants.tenant_id` avoids PostgreSQL evaluating
--    `uuidv7()` before the BEFORE INSERT trigger when a new writer supplies only `workspace_id`,
--    while preserving automatic UUIDv7 generation when both columns are omitted.

ALTER TABLE convert.tenants ALTER COLUMN tenant_id DROP DEFAULT;

DO $$
DECLARE
  v_table pg_catalog.name;
  v_nn_constraint pg_catalog.name;
  v_eq_constraint pg_catalog.name;
  v_tables CONSTANT pg_catalog.name[] := ARRAY[
    'tenants',
    'blocks',
    'config_apply_receipts',
    'config_audit_log',
    'copurchase_edges',
    'copurchase_product_counts',
    'copurchase_variant_counts',
    'events_rollup_daily',
    'experiment_exposures',
    'experiment_exposures_rollup_daily',
    'experiments',
    'gdpr_redaction_audit',
    'host_connections',
    'hosted_survey_submissions',
    'installed_app_extensions',
    'landing_pages',
    'order_receipts',
    'post_purchase_changeset_ledger',
    'post_purchase_funnel_state',
    'promo_placements',
    'quizzes',
    'redacted_orders',
    'rulesets',
    'survey_impressions',
    'survey_questions',
    'survey_responses',
    'tenant_order_counters'
  ];
BEGIN
  -- 2a. Expand columns and install BEFORE INSERT OR UPDATE sync triggers on all 27 tables.
  FOREACH v_table IN ARRAY v_tables LOOP
    EXECUTE pg_catalog.format(
      'ALTER TABLE convert.%I ADD COLUMN IF NOT EXISTS workspace_id pg_catalog.uuid',
      v_table
    );
    EXECUTE pg_catalog.format(
      'CREATE OR REPLACE TRIGGER sync_tenant_workspace_id '
      || 'BEFORE INSERT OR UPDATE ON convert.%I '
      || 'FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id()',
      v_table
    );
  END LOOP;

  -- 2b. Backfill exact existing tenant_id UUIDs (tenants first, then all 26 child tables),
  --     validate NOT NULL without scanning under ACCESS EXCLUSIVE, validate equality CHECK,
  --     and document the Phase 1 expand-contract column bridge.
  FOREACH v_table IN ARRAY v_tables LOOP
    EXECUTE pg_catalog.format(
      'UPDATE convert.%I SET workspace_id = tenant_id WHERE workspace_id IS NULL',
      v_table
    );

    v_nn_constraint := v_table || '_workspace_id_not_null';
    v_eq_constraint := v_table || '_workspace_id_eq_tenant_id';

    IF EXISTS (
      SELECT 1
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.format('convert.%I', v_table)::pg_catalog.regclass
         AND a.attname = 'workspace_id'
         AND NOT a.attnotnull
    ) THEN
      IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_constraint c
         WHERE c.conrelid = pg_catalog.format('convert.%I', v_table)::pg_catalog.regclass
           AND c.conname = v_nn_constraint
      ) THEN
        EXECUTE pg_catalog.format(
          'ALTER TABLE convert.%I ADD CONSTRAINT %I CHECK (workspace_id IS NOT NULL) NOT VALID',
          v_table,
          v_nn_constraint
        );
      END IF;
      EXECUTE pg_catalog.format(
        'ALTER TABLE convert.%I VALIDATE CONSTRAINT %I',
        v_table,
        v_nn_constraint
      );
      EXECUTE pg_catalog.format(
        'ALTER TABLE convert.%I ALTER COLUMN workspace_id SET NOT NULL',
        v_table
      );
      EXECUTE pg_catalog.format(
        'ALTER TABLE convert.%I DROP CONSTRAINT %I',
        v_table,
        v_nn_constraint
      );
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint c
       WHERE c.conrelid = pg_catalog.format('convert.%I', v_table)::pg_catalog.regclass
         AND c.conname = v_eq_constraint
    ) THEN
      EXECUTE pg_catalog.format(
        'ALTER TABLE convert.%I ADD CONSTRAINT %I CHECK (workspace_id = tenant_id) NOT VALID',
        v_table,
        v_eq_constraint
      );
    END IF;
    EXECUTE pg_catalog.format(
      'ALTER TABLE convert.%I VALIDATE CONSTRAINT %I',
      v_table,
      v_eq_constraint
    );

    EXECUTE pg_catalog.format(
      'COMMENT ON COLUMN convert.%I.workspace_id IS %L',
      v_table,
      'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.'
    );
  END LOOP;
END;
$$;

-- 3. Unique constraint on convert.tenants(workspace_id) & matching FKs on all 26 child tables -----

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'convert.tenants'::pg_catalog.regclass
       AND c.conname = 'tenants_workspace_id_key'
  ) THEN
    ALTER TABLE convert.tenants
      ADD CONSTRAINT tenants_workspace_id_key UNIQUE (workspace_id);
  END IF;
END;
$$;

DO $$
DECLARE
  rec record;
  v_fk_name pg_catalog.name;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('blocks', 'CASCADE'),
      ('config_apply_receipts', 'CASCADE'),
      ('config_audit_log', 'RESTRICT'),
      ('copurchase_edges', 'CASCADE'),
      ('copurchase_product_counts', 'CASCADE'),
      ('copurchase_variant_counts', 'CASCADE'),
      ('events_rollup_daily', 'CASCADE'),
      ('experiment_exposures', 'CASCADE'),
      ('experiment_exposures_rollup_daily', 'CASCADE'),
      ('experiments', 'CASCADE'),
      ('gdpr_redaction_audit', 'RESTRICT'),
      ('host_connections', 'CASCADE'),
      ('hosted_survey_submissions', 'CASCADE'),
      ('installed_app_extensions', 'CASCADE'),
      ('landing_pages', 'CASCADE'),
      ('order_receipts', 'CASCADE'),
      ('post_purchase_changeset_ledger', 'CASCADE'),
      ('post_purchase_funnel_state', 'CASCADE'),
      ('promo_placements', 'CASCADE'),
      ('quizzes', 'CASCADE'),
      ('redacted_orders', 'CASCADE'),
      ('rulesets', 'CASCADE'),
      ('survey_impressions', 'CASCADE'),
      ('survey_questions', 'CASCADE'),
      ('survey_responses', 'CASCADE'),
      ('tenant_order_counters', 'CASCADE')
    ) AS v(tbl, del_action)
  LOOP
    v_fk_name := rec.tbl || '_workspace_id_fkey';
    IF NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint c
       WHERE c.conrelid = pg_catalog.format('convert.%I', rec.tbl)::pg_catalog.regclass
         AND c.conname = v_fk_name
    ) THEN
      EXECUTE pg_catalog.format(
        'ALTER TABLE convert.%I ADD CONSTRAINT %I '
        || 'FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE %s NOT VALID',
        rec.tbl,
        v_fk_name,
        rec.del_action
      );
    END IF;
    EXECUTE pg_catalog.format(
      'ALTER TABLE convert.%I VALIDATE CONSTRAINT %I',
      rec.tbl,
      v_fk_name
    );
  END LOOP;
END;
$$;

-- 4. Parallel Phase-2-ready workspace_id unique & lookup indexes ----------------------------------
--    Allows Phase 2 cutover to switch ON CONFLICT targets (notably order_receipts,
--    experiment_exposures, host_connections, surveys, and config tables) and composite
--    references with zero lock downtime while keeping all legacy tenant_id indexes intact.

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_blocks_workspace_key
  ON convert.blocks (workspace_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_config_apply_receipts_workspace_key
  ON convert.config_apply_receipts (workspace_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_convert_config_audit_workspace_applied
  ON convert.config_audit_log (workspace_id, applied_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_copurchase_edges_workspace_pair
  ON convert.copurchase_edges (workspace_id, source_product_id, target_variant_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_copurchase_product_counts_workspace_prod
  ON convert.copurchase_product_counts (workspace_id, product_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_copurchase_variant_counts_workspace_var
  ON convert.copurchase_variant_counts (workspace_id, variant_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_events_rollup_daily_workspace_bucket
  ON convert.events_rollup_daily (
    workspace_id,
    rollup_date,
    surface,
    slot,
    block_key,
    experiment_key,
    variant_key,
    currency_code
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_exposures_workspace_exp_subject
  ON convert.experiment_exposures (workspace_id, experiment_key, subject_token_hash);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'convert.experiment_exposures_rollup_daily'::pg_catalog.regclass
       AND c.conname = 'uq_convert_exp_exposures_rollup_daily_workspace'
  ) THEN
    ALTER TABLE convert.experiment_exposures_rollup_daily
      ADD CONSTRAINT uq_convert_exp_exposures_rollup_daily_workspace
      UNIQUE NULLS NOT DISTINCT (
        workspace_id,
        rollup_date,
        experiment_key,
        variant_key,
        currency_code,
        conversion_currency,
        unit_verified
      );
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_experiments_workspace_key
  ON convert.experiments (workspace_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_experiments_workspace_experiment_id
  ON convert.experiments (workspace_id, experiment_id);

CREATE INDEX IF NOT EXISTS idx_convert_gdpr_redaction_audit_workspace
  ON convert.gdpr_redaction_audit (workspace_id, redacted_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_host_connections_workspace_host_dep
  ON convert.host_connections (workspace_id, host, deployment);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_hosted_survey_submissions_workspace_jti
  ON convert.hosted_survey_submissions (workspace_id, token_jti);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_installed_app_extensions_workspace_slug
  ON convert.installed_app_extensions (workspace_id, app_slug);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_landing_pages_workspace_key
  ON convert.landing_pages (workspace_id, key);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'convert.landing_pages'::pg_catalog.regclass
       AND c.conname = 'uq_convert_landing_pages_workspace_slug'
  ) THEN
    -- Preserve DEFERRABLE INITIALLY DEFERRED parity with landing_pages_tenant_id_slug_key
    -- so transactional slug swaps continue to succeed cleanly.
    ALTER TABLE convert.landing_pages
      ADD CONSTRAINT uq_convert_landing_pages_workspace_slug
      UNIQUE (workspace_id, slug) DEFERRABLE INITIALLY DEFERRED;
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_order_receipts_workspace_order
  ON convert.order_receipts (workspace_id, order_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_pp_ledger_workspace_key
  ON convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_pp_funnel_workspace_ref
  ON convert.post_purchase_funnel_state (workspace_id, reference_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_promo_placements_workspace_key
  ON convert.promo_placements (workspace_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_quizzes_workspace_key
  ON convert.quizzes (workspace_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_redacted_orders_workspace_hash
  ON convert.redacted_orders (workspace_id, order_id_hash);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_rulesets_workspace_key
  ON convert.rulesets (workspace_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_survey_impressions_workspace_key_order
  ON convert.survey_impressions (workspace_id, survey_key, order_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_survey_questions_workspace_key
  ON convert.survey_questions (workspace_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_survey_questions_workspace_survey_id
  ON convert.survey_questions (workspace_id, survey_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_survey_responses_workspace_key_order
  ON convert.survey_responses (workspace_id, survey_key, order_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_tenant_order_counters_workspace
  ON convert.tenant_order_counters (workspace_id);
