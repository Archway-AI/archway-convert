-- Security wave S4: tenant RLS on the workflow tables, complete shop and per-order customer redaction, and a
-- dedicated role for the one cross-tenant shop lookup.

-- H-10. The @archwayai/workflow-kit@0.1.0 tables, created here when the worker has not created them yet.
CREATE TABLE IF NOT EXISTS public.workflow_runs (
  run_id           UUID PRIMARY KEY,
  workspace_id     TEXT NOT NULL,
  workflow_name    TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'sleeping', 'waiting_signal',
    'completed', 'failed', 'cancelled', 'unknown_interrupted'
  )),
  input_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_json      JSONB,
  error_message    TEXT,
  wake_at          TIMESTAMPTZ,
  waiting_signal   TEXT,
  signal_seq       BIGINT NOT NULL DEFAULT 0,
  lease_owner      TEXT,
  claim_token      TEXT,
  lease_expires_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, idempotency_key)
);

ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS signal_seq BIGINT NOT NULL DEFAULT 0;
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS claim_token TEXT;

CREATE INDEX IF NOT EXISTS idx_workflow_runs_claimable
  ON public.workflow_runs (status, wake_at, created_at)
  WHERE status IN ('queued', 'sleeping', 'waiting_signal');

CREATE INDEX IF NOT EXISTS idx_workflow_runs_claimable_workflow
  ON public.workflow_runs (workflow_name, status, wake_at, created_at)
  WHERE status IN ('queued', 'sleeping', 'waiting_signal');

CREATE INDEX IF NOT EXISTS idx_workflow_runs_leases
  ON public.workflow_runs (lease_expires_at)
  WHERE status = 'running';

CREATE TABLE IF NOT EXISTS public.workflow_steps (
  run_id        UUID NOT NULL REFERENCES public.workflow_runs(run_id) ON DELETE CASCADE,
  step_id       TEXT NOT NULL,
  side_effect   BOOLEAN NOT NULL DEFAULT false,
  status        TEXT NOT NULL CHECK (status IN ('started', 'completed', 'failed', 'unknown')),
  attempts      INTEGER NOT NULL DEFAULT 1,
  output_json   JSONB,
  error_message TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at  TIMESTAMPTZ,
  PRIMARY KEY (run_id, step_id)
);

CREATE TABLE IF NOT EXISTS public.workflow_signals (
  signal_id    BIGSERIAL PRIMARY KEY,
  run_id       UUID NOT NULL REFERENCES public.workflow_runs(run_id) ON DELETE CASCADE,
  signal_name  TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  consumed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workflow_signals_unconsumed
  ON public.workflow_signals (run_id, signal_name, signal_id)
  WHERE consumed_at IS NULL;

-- Counts a workspace's live claims for the fair claim query.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_running_workspace
  ON public.workflow_runs (workspace_id)
  WHERE status = 'running';

-- The queue poller claims across every workspace, so it runs as a member of this role. Every tenant-scoped read,
-- signal and cancel runs as convert_app, which sees only its own workspace.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'convert_workflow_worker') THEN
    CREATE ROLE convert_workflow_worker NOLOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'convert_shop_lookup') THEN
    CREATE ROLE convert_shop_lookup NOLOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION;
  END IF;
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM convert_workflow_worker',
                            pg_catalog.current_database());
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM convert_shop_lookup',
                            pg_catalog.current_database());
END
$$;

ALTER TABLE public.workflow_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_steps FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_signals FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.workflow_runs;
CREATE POLICY tenant_isolation ON public.workflow_runs
  USING (workspace_id = convert.current_tenant_id()::pg_catalog.text)
  WITH CHECK (workspace_id = convert.current_tenant_id()::pg_catalog.text);

DROP POLICY IF EXISTS tenant_isolation ON public.workflow_steps;
CREATE POLICY tenant_isolation ON public.workflow_steps
  USING (EXISTS (
    SELECT 1 FROM public.workflow_runs r
     WHERE r.run_id = workflow_steps.run_id
       AND r.workspace_id = convert.current_tenant_id()::pg_catalog.text))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.workflow_runs r
     WHERE r.run_id = workflow_steps.run_id
       AND r.workspace_id = convert.current_tenant_id()::pg_catalog.text));

DROP POLICY IF EXISTS tenant_isolation ON public.workflow_signals;
CREATE POLICY tenant_isolation ON public.workflow_signals
  USING (EXISTS (
    SELECT 1 FROM public.workflow_runs r
     WHERE r.run_id = workflow_signals.run_id
       AND r.workspace_id = convert.current_tenant_id()::pg_catalog.text))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.workflow_runs r
     WHERE r.run_id = workflow_signals.run_id
       AND r.workspace_id = convert.current_tenant_id()::pg_catalog.text));

DROP POLICY IF EXISTS workflow_worker_queue ON public.workflow_runs;
CREATE POLICY workflow_worker_queue ON public.workflow_runs TO convert_workflow_worker
  USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS workflow_worker_queue ON public.workflow_steps;
CREATE POLICY workflow_worker_queue ON public.workflow_steps TO convert_workflow_worker
  USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS workflow_worker_queue ON public.workflow_signals;
CREATE POLICY workflow_worker_queue ON public.workflow_signals TO convert_workflow_worker
  USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.workflow_runs, public.workflow_steps, public.workflow_signals
  TO convert_app, convert_workflow_worker;
GRANT USAGE, SELECT ON SEQUENCE public.workflow_signals_signal_id_seq
  TO convert_app, convert_workflow_worker;

-- H-10. Shop and customer redactions share one audit trail.
ALTER TABLE convert.gdpr_redaction_audit
  ADD COLUMN IF NOT EXISTS redaction_kind pg_catalog.text NOT NULL DEFAULT 'shop';
ALTER TABLE convert.gdpr_redaction_audit
  DROP CONSTRAINT IF EXISTS gdpr_redaction_audit_redaction_kind_check;
ALTER TABLE convert.gdpr_redaction_audit
  ADD CONSTRAINT gdpr_redaction_audit_redaction_kind_check
  CHECK (redaction_kind IN ('shop', 'customer'));

CREATE INDEX IF NOT EXISTS idx_convert_survey_responses_tenant_order
  ON convert.survey_responses (tenant_id, order_id);
CREATE INDEX IF NOT EXISTS idx_convert_survey_impressions_tenant_order
  ON convert.survey_impressions (tenant_id, order_id);

-- convert_app cannot delete config apply receipts (migration 0010). shop/redact purges them, and the tenant's
-- workflow runs with their steps and signals, here, only for the caller's own uninstalled tenant.
CREATE OR REPLACE FUNCTION convert.redact_tenant_shop_data(p_tenant_id pg_catalog.uuid)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
DECLARE
  v_count pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'redact_tenant_shop_data: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM convert.tenants WHERE tenant_id = p_tenant_id AND status = 'uninstalled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'redact_tenant_shop_data: tenant is not uninstalled'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM convert.config_apply_receipts WHERE tenant_id = p_tenant_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  IF pg_catalog.to_regclass('public.workflow_runs') IS NOT NULL THEN
    DELETE FROM public.workflow_runs WHERE workspace_id = p_tenant_id::pg_catalog.text;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_total := v_total + v_count;
  END IF;
  RETURN v_total;
END
$$;

REVOKE ALL ON FUNCTION convert.redact_tenant_shop_data(pg_catalog.uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.redact_tenant_shop_data(pg_catalog.uuid) TO convert_app;

-- customers/redact arrives while a shop is installed, so any existing tenant may erase its own orders. Returns the
-- total rows deleted across every order-linked table; the audit row records the receipts deleted.
CREATE OR REPLACE FUNCTION convert.redact_customer_orders(
  p_tenant_id pg_catalog.uuid,
  p_order_ids pg_catalog.text[]
)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
DECLARE
  v_order_ids pg_catalog.text[];
  v_count pg_catalog.int4;
  v_receipts pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'redact_customer_orders: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM convert.tenants WHERE tenant_id = p_tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'redact_customer_orders: unknown tenant'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(pg_catalog.cardinality(p_order_ids), 0) > 1000 THEN
    RAISE EXCEPTION 'redact_customer_orders: at most 1000 order ids per call'
      USING ERRCODE = '22023';
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT o.id)
    INTO v_order_ids
    FROM pg_catalog.unnest(p_order_ids) AS o(id)
   WHERE o.id IS NOT NULL AND pg_catalog.btrim(o.id) <> '';
  IF v_order_ids IS NULL THEN
    RETURN 0;
  END IF;

  DELETE FROM convert.survey_responses
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.survey_impressions
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.experiment_exposures
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.order_receipts
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_receipts = ROW_COUNT;
  v_total := v_total + v_receipts;
  DELETE FROM convert.post_purchase_changeset_ledger
   WHERE tenant_id = p_tenant_id AND reference_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.post_purchase_funnel_state
   WHERE tenant_id = p_tenant_id AND reference_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  INSERT INTO convert.gdpr_redaction_audit (tenant_id, deleted_receipt_count, redaction_kind)
  VALUES (p_tenant_id, v_receipts, 'customer');
  RETURN v_total;
END
$$;

REVOKE ALL ON FUNCTION convert.redact_customer_orders(pg_catalog.uuid, pg_catalog.text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.redact_customer_orders(pg_catalog.uuid, pg_catalog.text[]) TO convert_app;

-- L-3. Only convert_shop_lookup resolves a shop to a tenant id. Tenant-scoped config writes ask a yes/no question
-- that never reveals the other tenant.
GRANT USAGE ON SCHEMA convert TO convert_shop_lookup;
REVOKE EXECUTE ON FUNCTION convert.resolve_active_shopify_tenant(pg_catalog.text) FROM PUBLIC, convert_app;
GRANT EXECUTE ON FUNCTION convert.resolve_active_shopify_tenant(pg_catalog.text) TO convert_shop_lookup;

CREATE OR REPLACE FUNCTION convert.is_shopify_shop_claimed_by_other_tenant(
  p_tenant_id pg_catalog.uuid,
  p_shop_domain pg_catalog.text
)
RETURNS pg_catalog.bool
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
AS $$
DECLARE
  v_domain pg_catalog.text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_shop_domain, ''), E' \t\n\r\f\x0B'));
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'is_shopify_shop_claimed_by_other_tenant: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_domain = '' THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM convert.host_connections hc
      JOIN convert.tenants t
        ON t.tenant_id = hc.tenant_id
       AND t.host = hc.host
       AND t.deployment = hc.deployment
     WHERE hc.host = 'shopify'
       AND hc.status = 'active'
       AND hc.shop_domain IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(hc.shop_domain, E' \t\n\r\f\x0B')) = v_domain
       AND t.host = 'shopify'
       AND t.status = 'active'
       AND t.tenant_id <> p_tenant_id
  );
END
$$;

REVOKE ALL ON FUNCTION convert.is_shopify_shop_claimed_by_other_tenant(pg_catalog.uuid, pg_catalog.text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.is_shopify_shop_claimed_by_other_tenant(pg_catalog.uuid, pg_catalog.text)
  TO convert_app;

-- A superuser migration hands both lookups to an owner that can read only the two tables they need. A managed
-- PostgreSQL migration role with BYPASSRLS but no SUPERUSER cannot create a BYPASSRLS role, so it keeps ownership.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'convert_shop_lookup_owner') THEN
    CREATE ROLE convert_shop_lookup_owner NOLOGIN NOSUPERUSER BYPASSRLS NOREPLICATION;
  END IF;
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM convert_shop_lookup_owner',
                            pg_catalog.current_database());
  GRANT USAGE ON SCHEMA convert TO convert_shop_lookup_owner;
  GRANT SELECT ON convert.tenants, convert.host_connections TO convert_shop_lookup_owner;
  GRANT EXECUTE ON FUNCTION convert.current_tenant_id() TO convert_shop_lookup_owner;
  ALTER FUNCTION convert.resolve_active_shopify_tenant(pg_catalog.text)
    OWNER TO convert_shop_lookup_owner;
  ALTER FUNCTION convert.is_shopify_shop_claimed_by_other_tenant(pg_catalog.uuid, pg_catalog.text)
    OWNER TO convert_shop_lookup_owner;
END
$$;
