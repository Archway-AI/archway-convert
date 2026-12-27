-- Wave 2A / 2C / 2E PostgreSQL 18 tenant-scope helper, InitPlan RLS policy
-- consolidation, and table catalog comments for Archway Convert.
--
-- Binding Astra 6.3 rules enforced here:
-- 1. Migrations 0001..0022 remain frozen (checksums enforced by packages/db/src/migrate.ts).
-- 2. `public.archway_tenant_id()` reads BOTH canonical `app.workspace_id` and legacy
--    `app.current_tenant_id` with STRICT conflict rejection (NO silent COALESCE):
--    - Both missing/empty -> NULL (fail-closed)
--    - Malformed non-empty UUID in either setting -> 22P02
--    - One populated -> returns UUID
--    - Both equal -> returns UUID
--    - Conflicting (`app.workspace_id <> app.current_tenant_id`) -> 22023
-- 3. All 30 Convert tables (27 in `convert.*` + 3 in `public.workflow_*`) have their tenant
--    isolation RLS policies rewritten in-place to `(SELECT public.archway_tenant_id())`
--    (PG18 InitPlan, zero duplicate permissive policies) while preserving all `tenant_id`
--    UUID columns, `ON CONFLICT (tenant_id, order_id)` receipts, Rust experiment bucketing
--    keys, and `convert_workflow_worker` queue policies intact.

SET LOCAL lock_timeout = '5s';

-- 1. Strict dual-GUC tenant scope helper ----------------------------------------------------------

CREATE OR REPLACE FUNCTION public.archway_tenant_id()
RETURNS pg_catalog.uuid
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $$
DECLARE
  v_workspace_raw pg_catalog.text := NULLIF(pg_catalog.current_setting('app.workspace_id', true), '');
  v_tenant_raw pg_catalog.text := NULLIF(pg_catalog.current_setting('app.current_tenant_id', true), '');
  v_workspace pg_catalog.uuid;
  v_tenant pg_catalog.uuid;
BEGIN
  IF v_workspace_raw IS NULL AND v_tenant_raw IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_workspace_raw IS NOT NULL THEN
    v_workspace := v_workspace_raw::pg_catalog.uuid;
  END IF;
  IF v_tenant_raw IS NOT NULL THEN
    v_tenant := v_tenant_raw::pg_catalog.uuid;
  END IF;
  IF v_workspace IS NOT NULL AND v_tenant IS NOT NULL AND v_workspace <> v_tenant THEN
    RAISE EXCEPTION 'conflicting tenant scope GUCs'
      USING ERRCODE = '22023';
  END IF;
  RETURN COALESCE(v_workspace, v_tenant);
END;
$$;

COMMENT ON FUNCTION public.archway_tenant_id() IS
  'Fail-closed PG18 tenant scope helper reading app.workspace_id and legacy app.current_tenant_id; rejects conflicting GUCs with 22023 and malformed UUIDs with 22P02.';

DO $$
DECLARE
  r pg_catalog.name;
BEGIN
  FOREACH r IN ARRAY ARRAY['convert_app', 'convert_workflow_worker', 'convert_shop_lookup', 'convert_shop_lookup_owner']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_tenant_id() TO %I', r);
    END IF;
  END LOOP;
END;
$$;

-- 2. Delegate convert.current_tenant_id() to public.archway_tenant_id() ---------------------------
--    Preserves `SET search_path = pg_catalog, pg_temp` expected by S1 security tests while
--    enforcing strict dual-GUC conflict detection inside SECURITY DEFINER helpers.

CREATE OR REPLACE FUNCTION convert.current_tenant_id()
RETURNS pg_catalog.uuid
LANGUAGE sql
STABLE
PARALLEL RESTRICTED
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT public.archway_tenant_id()
$$;

GRANT EXECUTE ON FUNCTION convert.current_tenant_id() TO convert_app;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'convert_shop_lookup_owner') THEN
    GRANT EXECUTE ON FUNCTION convert.current_tenant_id() TO convert_shop_lookup_owner;
  END IF;
END;
$$;

-- 3. Rewrite all 30 tenant-isolation RLS policies in-place to (SELECT public.archway_tenant_id()) -
--    Preserves exact policy names (zero duplicate permissive policies) and preserves
--    `workflow_worker_queue` policies on `public.workflow_*` for `convert_workflow_worker`.

DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('blocks', 'blocks_tenant_isolation'),
      ('config_apply_receipts', 'tenant_isolation'),
      ('config_audit_log', 'config_audit_log_tenant_isolation'),
      ('copurchase_edges', 'copurchase_edges_tenant_isolation'),
      ('copurchase_product_counts', 'copurchase_product_counts_tenant_isolation'),
      ('copurchase_variant_counts', 'copurchase_variant_counts_tenant_isolation'),
      ('events_rollup_daily', 'events_rollup_daily_tenant_isolation'),
      ('experiment_exposures', 'experiment_exposures_tenant_isolation'),
      ('experiment_exposures_rollup_daily', 'tenant_isolation'),
      ('experiments', 'experiments_tenant_isolation'),
      ('gdpr_redaction_audit', 'tenant_isolation'),
      ('host_connections', 'host_connections_tenant_isolation'),
      ('hosted_survey_submissions', 'tenant_isolation'),
      ('installed_app_extensions', 'tenant_isolation'),
      ('landing_pages', 'landing_pages_tenant_isolation'),
      ('order_receipts', 'order_receipts_tenant_isolation'),
      ('post_purchase_changeset_ledger', 'tenant_isolation'),
      ('post_purchase_funnel_state', 'tenant_isolation'),
      ('promo_placements', 'promo_placements_tenant_isolation'),
      ('quizzes', 'tenant_isolation'),
      ('redacted_orders', 'tenant_isolation'),
      ('rulesets', 'rulesets_tenant_isolation'),
      ('survey_impressions', 'survey_impressions_tenant_isolation'),
      ('survey_questions', 'survey_questions_tenant_isolation'),
      ('survey_responses', 'survey_responses_tenant_isolation'),
      ('tenant_order_counters', 'tenant_isolation'),
      ('tenants', 'tenants_tenant_isolation')
    ) AS v(tbl, pol)
  LOOP
    EXECUTE pg_catalog.format(
      'ALTER POLICY %I ON convert.%I USING (tenant_id = (SELECT public.archway_tenant_id())) WITH CHECK (tenant_id = (SELECT public.archway_tenant_id()))',
      rec.pol,
      rec.tbl
    );
  END LOOP;
END;
$$;

ALTER POLICY tenant_isolation ON public.workflow_runs
  USING (workspace_id = (SELECT public.archway_tenant_id())::pg_catalog.text)
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id())::pg_catalog.text);

ALTER POLICY tenant_isolation ON public.workflow_steps
  USING (
    EXISTS (
      SELECT 1
      FROM public.workflow_runs r
      WHERE r.run_id = workflow_steps.run_id
        AND r.workspace_id = (SELECT public.archway_tenant_id())::pg_catalog.text
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.workflow_runs r
      WHERE r.run_id = workflow_steps.run_id
        AND r.workspace_id = (SELECT public.archway_tenant_id())::pg_catalog.text
    )
  );

ALTER POLICY tenant_isolation ON public.workflow_signals
  USING (
    EXISTS (
      SELECT 1
      FROM public.workflow_runs r
      WHERE r.run_id = workflow_signals.run_id
        AND r.workspace_id = (SELECT public.archway_tenant_id())::pg_catalog.text
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.workflow_runs r
      WHERE r.run_id = workflow_signals.run_id
        AND r.workspace_id = (SELECT public.archway_tenant_id())::pg_catalog.text
    )
  );

-- 4. Concise catalog comments for all 30 Convert tables -------------------------------------------

DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('convert', 'blocks', 'Tenant-scoped CRO UI block placements across cart, checkout, thank-you, and order-status slots.'),
      ('convert', 'config_apply_receipts', 'Idempotency and audit receipts for Estate Config-as-Code v1 apply operations.'),
      ('convert', 'config_audit_log', 'Append-only tenant configuration version audit trail protected against update and delete.'),
      ('convert', 'copurchase_edges', 'Computed product-to-variant co-purchase graph edges with support, confidence, and lift scores.'),
      ('convert', 'copurchase_product_counts', 'Per-product order frequency counters backing co-purchase lift calculations.'),
      ('convert', 'copurchase_variant_counts', 'Per-variant order frequency counters backing co-purchase lift calculations.'),
      ('convert', 'events_rollup_daily', 'Daily aggregated surface, slot, block, and experiment conversion and revenue rollups.'),
      ('convert', 'experiment_exposures', 'Per-subject experiment variant assignments, cart tokens, and order attribution records.'),
      ('convert', 'experiment_exposures_rollup_daily', 'Trigger-maintained daily experiment exposure and attributed revenue rollups.'),
      ('convert', 'experiments', 'Tenant-scoped A/B and holdout experiment definitions and variant weight splits.'),
      ('convert', 'gdpr_redaction_audit', 'Append-only audit log recording completed shop and per-order customer GDPR redactions.'),
      ('convert', 'host_connections', 'Active and disconnected Shopify and Archway Commerce host connection metadata per tenant.'),
      ('convert', 'hosted_survey_submissions', 'Deduplicated hosted post-purchase and standalone survey submission records.'),
      ('convert', 'installed_app_extensions', 'Installed storefront, checkout, and post-purchase app extension registrations per tenant.'),
      ('convert', 'landing_pages', 'Published CRO landing page bindings connecting CMS documents, rulesets, and experiments.'),
      ('convert', 'order_receipts', 'Append-only ingested order line receipts keyed by (tenant_id, order_id) for attribution and co-purchase.'),
      ('convert', 'post_purchase_changeset_ledger', 'Append-only ledger of accepted Shopify post-purchase upsell changeset mutations.'),
      ('convert', 'post_purchase_funnel_state', 'Per-checkout stateful post-purchase upsell funnel step progression and offer history.'),
      ('convert', 'promo_placements', 'Storefront promotional bar, overlay, and merchandising placement configurations.'),
      ('convert', 'quizzes', 'Merchant-authored interactive product recommendation quiz definitions and branching rules.'),
      ('convert', 'redacted_orders', 'Order ID exclusion tombstones preventing redacted orders from re-entering attribution or rollups.'),
      ('convert', 'rulesets', 'Versioned merchandising and targeting ruleset definitions evaluated by the Rust kernel.'),
      ('convert', 'survey_impressions', 'Per-order post-purchase survey impression records for response-rate analytics.'),
      ('convert', 'survey_questions', 'Tenant-scoped post-purchase and hosted survey question definitions and answer options.'),
      ('convert', 'survey_responses', 'Customer survey answer records and Shopify metafield sync status tracking.'),
      ('convert', 'tenant_order_counters', 'O(1) per-tenant order counts and scheduled co-purchase full-refresh thresholds.'),
      ('convert', 'tenants', 'Root tenant registry holding internal UUIDv7 tenant_id, host binding, status, and snapshot revision.'),
      ('public', 'workflow_runs', 'Durable workflow execution records isolated by workspace_id for convert_app and open to convert_workflow_worker.'),
      ('public', 'workflow_signals', 'Inbound workflow signals scoped via parent workflow_runs row under FORCE RLS.'),
      ('public', 'workflow_steps', 'Durable workflow step checkpoints scoped via parent workflow_runs row under FORCE RLS.')
    ) AS v(sch, tbl, descr)
  LOOP
    IF pg_catalog.to_regclass(pg_catalog.format('%I.%I', rec.sch, rec.tbl)) IS NOT NULL THEN
      EXECUTE pg_catalog.format('COMMENT ON TABLE %I.%I IS %L', rec.sch, rec.tbl, rec.descr);
    END IF;
  END LOOP;
END;
$$;
