-- Durable, PII-free per-tenant redaction exclusion ledger under PG18 FORCE RLS.
-- Prevents delayed outbox replays or retries from recreating order receipts after customers/redact.

CREATE TABLE IF NOT EXISTS convert.redacted_orders (
  tenant_id     pg_catalog.uuid NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  order_id_hash pg_catalog.text NOT NULL CHECK (order_id_hash ~ '^[0-9a-f]{64}$'),
  redacted_at   pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, order_id_hash)
);

ALTER TABLE convert.redacted_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.redacted_orders FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.redacted_orders;
CREATE POLICY tenant_isolation ON convert.redacted_orders
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

-- Only audited SECURITY DEFINER redaction procedures may write or purge exclusion digests.
GRANT SELECT ON convert.redacted_orders TO convert_app;
REVOKE INSERT, UPDATE, DELETE ON convert.redacted_orders FROM convert_app;

-- shop/redact (0015's convert.redact_tenant_shop_data, same signature, owner, grants and return count)
-- also removes per-order redaction exclusion digests when the uninstalled shop is fully purged.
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
  DELETE FROM convert.redacted_orders WHERE tenant_id = p_tenant_id;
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

-- customers/redact (0017's convert.redact_customer_orders, same signature, owner, grants, lock order and return count)
-- records durable SHA-256 exclusion digests for every named order under the tenant co-purchase lock so a delayed
-- delivery or outbox retry can never recreate an erased receipt, even when redaction arrives before the order.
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
  v_locked pg_catalog.text[];
  v_count pg_catalog.int4;
  v_receipts pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'redact_customer_orders: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM convert.tenants WHERE tenant_id = p_tenant_id FOR KEY SHARE;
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

  -- Level 2, before the co-purchase lock and any row lock: shop/redact deletes the same rows under its exclusive one.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('convert.post_purchase_tenant:' || p_tenant_id::pg_catalog.text, 0));

  -- The co-purchase lock order ingestion, rebuilds and metric refreshes take (packages/host/src/copurchase.ts).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('convert.copurchase:' || p_tenant_id::pg_catalog.text, 0));

  -- Record opaque SHA-256 exclusion digests for both raw and canonical Shopify GID forms before erasing rows.
  INSERT INTO convert.redacted_orders (tenant_id, order_id_hash)
  SELECT p_tenant_id,
         pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(k.key, 'UTF8')), 'hex')
    FROM (
      SELECT o.id AS key
        FROM pg_catalog.unnest(v_order_ids) AS o(id)
      UNION
      SELECT 'gid://shopify/Order/' || o.id AS key
        FROM pg_catalog.unnest(v_order_ids) AS o(id)
       WHERE o.id ~ '^[1-9][0-9]{0,19}$'
      UNION
      SELECT pg_catalog.substr(o.id, 21) AS key
        FROM pg_catalog.unnest(v_order_ids) AS o(id)
       WHERE o.id ~ '^gid://shopify/Order/[1-9][0-9]{0,19}$'
    ) k
  ON CONFLICT (tenant_id, order_id_hash) DO NOTHING;

  DELETE FROM convert.survey_responses
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.survey_impressions
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.hosted_survey_submissions
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.experiment_exposures
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  v_locked := '{}';
  LOOP
    SELECT pg_catalog.array_agg(DISTINCT t.token)
      INTO v_tokens
      FROM convert.order_receipts r
     CROSS JOIN LATERAL (VALUES (r.checkout_token), (r.order_token)) AS t(token)
     WHERE r.tenant_id = p_tenant_id AND r.order_id = ANY (v_order_ids) AND t.token IS NOT NULL;
    SELECT pg_catalog.array_agg(DISTINCT m.id)
      INTO v_references
      FROM (
        SELECT o.id FROM pg_catalog.unnest(v_order_ids) AS o(id)
        UNION ALL
        SELECT t.id FROM pg_catalog.unnest(coalesce(v_tokens, '{}')) AS t(id)
        UNION ALL
        SELECT l.reference_id FROM convert.post_purchase_changeset_ledger l
         WHERE l.tenant_id = p_tenant_id AND l.order_id = ANY (v_order_ids)
        UNION ALL
        SELECT f.reference_id FROM convert.post_purchase_funnel_state f
         WHERE f.tenant_id = p_tenant_id AND f.order_id = ANY (v_order_ids)
      ) m(id);
    EXIT WHEN v_references <@ v_locked;
    PERFORM convert.lock_post_purchase_references(p_tenant_id, v_references);
    v_locked := v_locked || v_references;
  END LOOP;

  DELETE FROM convert.order_receipts
   WHERE tenant_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_receipts = ROW_COUNT;
  v_total := v_total + v_receipts;

  -- Ledger rows first, then funnel rows, the order every post-purchase writer and the retention purge use.
  DELETE FROM convert.post_purchase_changeset_ledger
   WHERE tenant_id = p_tenant_id AND reference_id = ANY (v_references);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.post_purchase_funnel_state
   WHERE tenant_id = p_tenant_id AND reference_id = ANY (v_references);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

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
