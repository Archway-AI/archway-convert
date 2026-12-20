-- Security wave S4: tenant RLS on the workflow tables, complete shop and per-order customer redaction, and a
-- dedicated role for the one cross-tenant shop lookup.

-- L-3. The two shop lookups below read FORCE RLS tables with row_security = off, so their owner must bypass RLS.
-- Accepted migration roles: SUPERUSER (hands them to a new NOLOGIN BYPASSRLS convert_shop_lookup_owner), a role
-- with SET on a pre-provisioned BYPASSRLS convert_shop_lookup_owner (hands them to it; ALTER ... OWNER TO needs SET,
-- not just membership), or a managed role with BYPASSRLS (keeps them). Any other role is refused here, before anything changes, instead of installing lookups that cannot answer.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
              WHERE r.rolname = 'convert_shop_lookup_owner' AND r.rolbypassrls
                AND pg_catalog.pg_has_role(current_user, r.oid, 'SET')) THEN
    RETURN;
  END IF;
  RAISE EXCEPTION '0015_security_wave_s4: the migration role must be SUPERUSER, have BYPASSRLS, or hold SET on a BYPASSRLS convert_shop_lookup_owner role'
    USING ERRCODE = '42501';
END
$$;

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

-- Post-purchase rows are keyed by Shopify's checkout reference, but customers/redact names orders. The order id is
-- recorded beside the reference from whichever arrives second: the caller's orderId, or the orders/create receipt
-- whose checkout_token or token equals the reference (looked up by the API, or linked by the webhook below).
ALTER TABLE convert.post_purchase_changeset_ledger ADD COLUMN IF NOT EXISTS order_id pg_catalog.text;
ALTER TABLE convert.post_purchase_funnel_state ADD COLUMN IF NOT EXISTS order_id pg_catalog.text;
-- A blank order id would count as linked and block the real one, so the column holds an order id or nothing.
UPDATE convert.post_purchase_changeset_ledger SET order_id = NULL
 WHERE order_id IS NOT NULL AND pg_catalog.btrim(order_id, E' \t\n\r\f\x0B') = '';
UPDATE convert.post_purchase_funnel_state SET order_id = NULL
 WHERE order_id IS NOT NULL AND pg_catalog.btrim(order_id, E' \t\n\r\f\x0B') = '';
ALTER TABLE convert.post_purchase_changeset_ledger
  DROP CONSTRAINT IF EXISTS post_purchase_changeset_ledger_order_id_not_blank;
ALTER TABLE convert.post_purchase_changeset_ledger
  ADD CONSTRAINT post_purchase_changeset_ledger_order_id_not_blank
  CHECK (order_id IS NULL OR pg_catalog.btrim(order_id, E' \t\n\r\f\x0B') <> '');
ALTER TABLE convert.post_purchase_funnel_state
  DROP CONSTRAINT IF EXISTS post_purchase_funnel_state_order_id_not_blank;
ALTER TABLE convert.post_purchase_funnel_state
  ADD CONSTRAINT post_purchase_funnel_state_order_id_not_blank
  CHECK (order_id IS NULL OR pg_catalog.btrim(order_id, E' \t\n\r\f\x0B') <> '');
CREATE INDEX IF NOT EXISTS idx_convert_pp_ledger_tenant_order
  ON convert.post_purchase_changeset_ledger (tenant_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_convert_pp_funnel_tenant_order
  ON convert.post_purchase_funnel_state (tenant_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_convert_pp_ledger_tenant_reference
  ON convert.post_purchase_changeset_ledger (tenant_id, reference_id);

ALTER TABLE convert.order_receipts ADD COLUMN IF NOT EXISTS checkout_token pg_catalog.text;
ALTER TABLE convert.order_receipts ADD COLUMN IF NOT EXISTS order_token pg_catalog.text;
CREATE INDEX IF NOT EXISTS idx_convert_order_receipts_tenant_checkout_token
  ON convert.order_receipts (tenant_id, checkout_token) WHERE checkout_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_convert_order_receipts_tenant_order_token
  ON convert.order_receipts (tenant_id, order_token) WHERE order_token IS NOT NULL;

-- Takes the per-purchase lock the post-purchase API takes (apps/api/src/routes/post-purchase.ts lockPurchase) for
-- each reference, in a fixed order. The API looks up the receipt under the same lock, so a purchase and its
-- orders/create link whichever commits first.
CREATE OR REPLACE FUNCTION convert.lock_post_purchase_references(
  p_tenant_id pg_catalog.uuid,
  p_reference_ids pg_catalog.text[]
)
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, convert, pg_temp AS $$
  SELECT pg_catalog.count(pg_catalog.pg_advisory_xact_lock(
           pg_catalog.hashtextextended(p_tenant_id::pg_catalog.text || ':' || r.id, 0)))
    FROM (SELECT DISTINCT u.id FROM pg_catalog.unnest(p_reference_ids) AS u(id)
           WHERE u.id IS NOT NULL ORDER BY u.id) r;
$$;

REVOKE ALL ON FUNCTION convert.lock_post_purchase_references(pg_catalog.uuid, pg_catalog.text[]) FROM PUBLIC;

-- orders/create records the order id on the post-purchase rows of its checkout. convert_app cannot update the
-- append-only ledger, so this runs as the owner, for the caller's own tenant, and only fills an empty order id.
CREATE OR REPLACE FUNCTION convert.link_post_purchase_orders(
  p_tenant_id pg_catalog.uuid,
  p_reference_ids pg_catalog.text[],
  p_order_ids pg_catalog.text[]
)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
DECLARE
  v_count pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'link_post_purchase_orders: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(pg_catalog.cardinality(p_reference_ids), 0) <> coalesce(pg_catalog.cardinality(p_order_ids), 0) THEN
    RAISE EXCEPTION 'link_post_purchase_orders: one order id per reference'
      USING ERRCODE = '22023';
  END IF;
  IF coalesce(pg_catalog.cardinality(p_reference_ids), 0) = 0 THEN
    RETURN 0;
  END IF;
  PERFORM convert.lock_post_purchase_references(p_tenant_id, p_reference_ids);
  -- One order per reference: the first non-blank pair wins, so a repeated token never links two orders at once.
  UPDATE convert.post_purchase_changeset_ledger l
     SET order_id = k.order_id
    FROM (SELECT DISTINCT ON (u.reference_id) u.reference_id, pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') AS order_id
            FROM unnest(p_reference_ids, p_order_ids) WITH ORDINALITY AS u(reference_id, order_id, n)
           WHERE pg_catalog.btrim(u.reference_id, E' \t\n\r\f\x0B') <> '' AND pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') <> ''
           ORDER BY u.reference_id, u.n) k
   WHERE l.tenant_id = p_tenant_id AND l.reference_id = k.reference_id
     AND (l.order_id IS NULL OR pg_catalog.btrim(l.order_id, E' \t\n\r\f\x0B') = '');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  UPDATE convert.post_purchase_funnel_state f
     SET order_id = k.order_id, updated_at = pg_catalog.now()
    FROM (SELECT DISTINCT ON (u.reference_id) u.reference_id, pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') AS order_id
            FROM unnest(p_reference_ids, p_order_ids) WITH ORDINALITY AS u(reference_id, order_id, n)
           WHERE pg_catalog.btrim(u.reference_id, E' \t\n\r\f\x0B') <> '' AND pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') <> ''
           ORDER BY u.reference_id, u.n) k
   WHERE f.tenant_id = p_tenant_id AND f.reference_id = k.reference_id
     AND (f.order_id IS NULL OR pg_catalog.btrim(f.order_id, E' \t\n\r\f\x0B') = '');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  RETURN v_total;
END
$$;

REVOKE ALL ON FUNCTION convert.link_post_purchase_orders(pg_catalog.uuid, pg_catalog.text[], pg_catalog.text[])
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.link_post_purchase_orders(pg_catalog.uuid, pg_catalog.text[], pg_catalog.text[])
  TO convert_app;

-- customers/redact dropped the co-purchase matrix built from the erased receipts; the next order ingestion, or an
-- explicit rebuild, rebuilds it from the surviving receipts and clears this.
ALTER TABLE convert.tenant_order_counters
  ADD COLUMN IF NOT EXISTS copurchase_rebuild_required pg_catalog.bool NOT NULL DEFAULT false;

-- convert_app cannot delete config apply receipts (migration 0010) or change the append-only config audit log
-- (migration 0001). shop/redact purges the receipts and the tenant's workflow runs with their steps and signals, and
-- scrubs the merchant's actor, profile digest and change summary from every audit row, here, only for the caller's
-- own uninstalled tenant. Each audit row keeps its id, tenant, versions and time as evidence that a change happened.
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
  UPDATE convert.config_audit_log
     SET actor = 'redacted', profile_digest = 'redacted', summary_json = '{"redacted": true}'::pg_catalog.jsonb
   WHERE tenant_id = p_tenant_id
     AND (actor IS DISTINCT FROM 'redacted'
          OR profile_digest IS DISTINCT FROM 'redacted'
          OR summary_json IS DISTINCT FROM '{"redacted": true}'::pg_catalog.jsonb);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  RETURN v_total;
END
$$;

REVOKE ALL ON FUNCTION convert.redact_tenant_shop_data(pg_catalog.uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.redact_tenant_shop_data(pg_catalog.uuid) TO convert_app;

-- customers/redact arrives while a shop is installed, so any existing tenant may erase its own orders. Returns the
-- total rows deleted across every order-linked table; the audit row records the receipts deleted.
-- Post-purchase rows match on the recorded order id, on a reference equal to an order key, or on a reference equal to
-- an erased receipt's checkout_token or token, and every row sharing a matched reference goes too, so a funnel state
-- and its ledger leave together even when only one recorded the order. The order counter is reset to the surviving
-- receipts, and the co-purchase counts and edges built from the erased ones are dropped and marked
-- copurchase_rebuild_required: the next order ingestion (or rebuildCopurchaseMatrix) rebuilds them from the surviving
-- receipts, under the same tenant lock order ingestion takes.
CREATE OR REPLACE FUNCTION convert.redact_customer_orders(
  p_tenant_id pg_catalog.uuid,
  p_order_ids pg_catalog.text[]
)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
DECLARE
  v_order_ids pg_catalog.text[];
  v_references pg_catalog.text[];
  v_tokens pg_catalog.text[];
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
   WHERE o.id IS NOT NULL AND pg_catalog.btrim(o.id, E' \t\n\r\f\x0B') <> '';
  IF v_order_ids IS NULL THEN
    RETURN 0;
  END IF;

  -- The co-purchase lock order ingestion, rebuilds and metric refreshes take (packages/host/src/copurchase.ts).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('convert.copurchase:' || p_tenant_id::pg_catalog.text, 0));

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
  -- A receipt's checkout tokens name the purchase references of its post-purchase rows, linked or not. Read before
  -- the receipts go, and locked as the post-purchase API locks a purchase, so none is linked to these orders after.
  SELECT pg_catalog.array_agg(DISTINCT t.token)
    INTO v_tokens
    FROM convert.order_receipts r
   CROSS JOIN LATERAL (VALUES (r.checkout_token), (r.order_token)) AS t(token)
   WHERE r.tenant_id = p_tenant_id AND r.order_id = ANY (v_order_ids) AND t.token IS NOT NULL;
  IF v_tokens IS NOT NULL THEN
    PERFORM convert.lock_post_purchase_references(p_tenant_id, v_tokens);
  END IF;

  DELETE FROM convert.order_receipts
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_receipts = ROW_COUNT;
  v_total := v_total + v_receipts;

  SELECT pg_catalog.array_agg(DISTINCT m.reference_id)
    INTO v_references
    FROM (
      SELECT l.reference_id FROM convert.post_purchase_changeset_ledger l
       WHERE l.tenant_id = p_tenant_id
         AND (l.order_id = ANY (v_order_ids) OR l.reference_id = ANY (v_order_ids)
              OR l.reference_id = ANY (coalesce(v_tokens, '{}')))
      UNION ALL
      SELECT f.reference_id FROM convert.post_purchase_funnel_state f
       WHERE f.tenant_id = p_tenant_id
         AND (f.order_id = ANY (v_order_ids) OR f.reference_id = ANY (v_order_ids)
              OR f.reference_id = ANY (coalesce(v_tokens, '{}')))
    ) m;
  IF v_references IS NOT NULL THEN
    DELETE FROM convert.post_purchase_changeset_ledger
     WHERE tenant_id = p_tenant_id AND reference_id = ANY (v_references);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_total := v_total + v_count;
    DELETE FROM convert.post_purchase_funnel_state
     WHERE tenant_id = p_tenant_id AND reference_id = ANY (v_references);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_total := v_total + v_count;
  END IF;

  IF v_receipts > 0 THEN
    INSERT INTO convert.tenant_order_counters AS c
      (tenant_id, order_count, next_copurchase_refresh_at_order, copurchase_rebuild_required)
    SELECT p_tenant_id, n, n + 1, true
      FROM (SELECT pg_catalog.count(*) AS n FROM convert.order_receipts WHERE tenant_id = p_tenant_id) remaining
    ON CONFLICT (tenant_id) DO UPDATE
       SET order_count = excluded.order_count,
           next_copurchase_refresh_at_order = excluded.next_copurchase_refresh_at_order,
           copurchase_rebuild_required = true,
           updated_at = pg_catalog.now();
    DELETE FROM convert.copurchase_edges WHERE tenant_id = p_tenant_id;
    DELETE FROM convert.copurchase_product_counts WHERE tenant_id = p_tenant_id;
    DELETE FROM convert.copurchase_variant_counts WHERE tenant_id = p_tenant_id;
  END IF;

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

-- Ownership of both lookups, by the migration role the preflight at the top accepted. A SUPERUSER creates
-- convert_shop_lookup_owner, a NOLOGIN BYPASSRLS role that can read only the two tables the lookups need, and hands
-- both lookups to it. A role with SET on a pre-provisioned BYPASSRLS convert_shop_lookup_owner hands them to that role (it
-- briefly holds CREATE on schema convert, which ALTER ... OWNER requires of a non-superuser's new owner). A managed
-- BYPASSRLS role that cannot create BYPASSRLS roles keeps them.
DO $$
DECLARE
  v_super pg_catalog.bool;
  v_bypass pg_catalog.bool;
  v_can_set pg_catalog.bool;
BEGIN
  SELECT rolsuper, rolbypassrls INTO v_super, v_bypass
    FROM pg_catalog.pg_roles WHERE rolname = current_user;
  v_can_set := EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
                      WHERE r.rolname = 'convert_shop_lookup_owner' AND r.rolbypassrls
                        AND pg_catalog.pg_has_role(current_user, r.oid, 'SET'));
  IF NOT v_super AND NOT v_can_set THEN
    IF v_bypass THEN
      RETURN;
    END IF;
    RAISE EXCEPTION '0015_security_wave_s4: the migration role cannot own the shop lookups'
      USING ERRCODE = '42501';
  END IF;
  IF v_super AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'convert_shop_lookup_owner') THEN
    CREATE ROLE convert_shop_lookup_owner NOLOGIN NOSUPERUSER BYPASSRLS NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                  WHERE rolname = 'convert_shop_lookup_owner' AND rolbypassrls AND NOT rolsuper) THEN
    RAISE EXCEPTION '0015_security_wave_s4: convert_shop_lookup_owner must be NOSUPERUSER BYPASSRLS'
      USING ERRCODE = '42501';
  END IF;
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM convert_shop_lookup_owner',
                            pg_catalog.current_database());
  GRANT USAGE ON SCHEMA convert TO convert_shop_lookup_owner;
  GRANT SELECT ON convert.tenants, convert.host_connections TO convert_shop_lookup_owner;
  GRANT EXECUTE ON FUNCTION convert.current_tenant_id() TO convert_shop_lookup_owner;
  IF NOT v_super THEN
    GRANT CREATE ON SCHEMA convert TO convert_shop_lookup_owner;
  END IF;
  ALTER FUNCTION convert.resolve_active_shopify_tenant(pg_catalog.text)
    OWNER TO convert_shop_lookup_owner;
  ALTER FUNCTION convert.is_shopify_shop_claimed_by_other_tenant(pg_catalog.uuid, pg_catalog.text)
    OWNER TO convert_shop_lookup_owner;
  IF NOT v_super THEN
    REVOKE CREATE ON SCHEMA convert FROM convert_shop_lookup_owner;
  END IF;
END
$$;
