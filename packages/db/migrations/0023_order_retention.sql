-- One order-erasure path for customers/redact and automatic expiry. Exclusion digests
-- remain until shop/redact so delayed deliveries cannot undo a retention sweep.
-- The same ownership rules as 0016: the purge reads FORCE RLS tables, so its owner must bypass RLS.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles
              WHERE rolname = 'convert_retention_owner'
                AND (rolsuper OR rolcanlogin OR NOT rolbypassrls)) THEN
    RAISE EXCEPTION '0023_order_retention: the existing convert_retention_owner role must be NOLOGIN NOSUPERUSER BYPASSRLS'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                  WHERE rolname = current_user AND (rolsuper OR rolbypassrls))
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                      WHERE rolname = 'convert_retention_owner'
                        AND pg_catalog.pg_has_role(current_user, oid, 'SET')) THEN
    RAISE EXCEPTION '0023_order_retention: the migration role must be SUPERUSER, have BYPASSRLS, or hold SET on convert_retention_owner'
      USING ERRCODE = '42501';
  END IF;
END
$$;

ALTER TABLE convert.gdpr_redaction_audit
  DROP CONSTRAINT gdpr_redaction_audit_redaction_kind_check,
  ADD CONSTRAINT gdpr_redaction_audit_redaction_kind_check
    CHECK (redaction_kind IN ('shop', 'customer', 'retention'));

CREATE INDEX idx_order_receipts_oldest ON convert.order_receipts(received_at, tenant_id);
CREATE INDEX idx_order_receipts_tenant_oldest ON convert.order_receipts(tenant_id, received_at, order_id);

-- 0022's shared deletion logic, with expiry selection under the locks and a distinct audit kind.
CREATE FUNCTION convert.erase_order_records(
  p_tenant_id pg_catalog.uuid,
  p_order_ids pg_catalog.text[],
  p_expiry_limit pg_catalog.int4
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
  -- Level 2, before the co-purchase lock and any row lock: shop/redact deletes the same rows under its exclusive one.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('convert.post_purchase_tenant:' || p_tenant_id::pg_catalog.text, 0));

  -- The co-purchase lock order ingestion, rebuilds and metric refreshes take (packages/host/src/copurchase.ts).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('convert.copurchase:' || p_tenant_id::pg_catalog.text, 0));

  -- Select the batch *after* taking the same tenant locks as order ingestion and erasure.
  -- Expiry never accepts order IDs or a clock from the worker.
  IF p_expiry_limit IS NOT NULL THEN
    IF p_expiry_limit < 1 OR p_expiry_limit > 1000 OR p_order_ids IS NOT NULL THEN
      RAISE EXCEPTION 'erase_order_records: invalid expiry parameters' USING ERRCODE = '22023';
    END IF;
    SELECT pg_catalog.array_agg(o.order_id)
      INTO v_order_ids
      FROM (SELECT order_id FROM convert.order_receipts
             WHERE tenant_id = p_tenant_id
               AND received_at < pg_catalog.now() - pg_catalog.make_interval(months => 13)
             ORDER BY received_at, order_id LIMIT p_expiry_limit) o;
  ELSE
    IF coalesce(pg_catalog.cardinality(p_order_ids), 0) > 1000 THEN
      RAISE EXCEPTION 'redact_customer_orders: at most 1000 order ids per call'
        USING ERRCODE = '22023';
    END IF;
    SELECT pg_catalog.array_agg(DISTINCT o.id)
      INTO v_order_ids
      FROM pg_catalog.unnest(p_order_ids) AS o(id)
     WHERE o.id IS NOT NULL AND pg_catalog.btrim(o.id, E' \t\n\r\f\x0B') <> '';
  END IF;
  IF v_order_ids IS NULL THEN
    RETURN 0;
  END IF;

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
  VALUES (p_tenant_id, v_receipts, CASE WHEN p_expiry_limit IS NULL THEN 'customer' ELSE 'retention' END);
  RETURN CASE WHEN p_expiry_limit IS NULL THEN v_total ELSE v_receipts END;
END
$$;

REVOKE ALL ON FUNCTION convert.erase_order_records(uuid, text[], integer)
  FROM PUBLIC, convert_app, convert_workflow_worker;

CREATE OR REPLACE FUNCTION convert.redact_customer_orders(p_tenant_id uuid, p_order_ids text[])
RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
  SELECT convert.erase_order_records(p_tenant_id, p_order_ids, NULL);
$$;

-- The worker can ask for a bounded batch from the oldest tenant, never target its own tenant or orders.
-- Restore the calling transaction's scope before returning. Exceptions roll back SET LOCAL.
CREATE FUNCTION convert.purge_expired_order_receipts(p_batch_limit integer DEFAULT 1000)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
SET timezone = 'UTC'
AS $$
DECLARE
  v_tenant uuid;
  v_previous text := pg_catalog.current_setting('app.current_tenant_id', true);
  v_deleted integer;
BEGIN
  IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 1000 THEN
    RAISE EXCEPTION 'purge_expired_order_receipts: expected 1 to 1000 receipts' USING ERRCODE = '22023';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(7918450320) THEN
    RETURN 0;
  END IF;
  SELECT tenant_id INTO v_tenant FROM convert.order_receipts
   WHERE received_at < pg_catalog.now() - pg_catalog.make_interval(months => 13)
   ORDER BY received_at, tenant_id LIMIT 1;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  PERFORM pg_catalog.set_config('app.current_tenant_id', v_tenant::text, true);
  v_deleted := convert.erase_order_records(v_tenant, NULL, p_batch_limit);
  PERFORM pg_catalog.set_config('app.current_tenant_id', coalesce(v_previous, ''), true);
  RETURN v_deleted;
END
$$;

REVOKE ALL ON FUNCTION convert.purge_expired_order_receipts(integer) FROM PUBLIC, convert_app;
GRANT EXECUTE ON FUNCTION convert.purge_expired_order_receipts(integer) TO convert_workflow_worker;

-- Hands the purge to convert_retention_owner as 0016 does. A managed BYPASSRLS role without SET on it keeps the purge.
DO $$
DECLARE
  v_super CONSTANT pg_catalog.bool := (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user);
BEGIN
  IF NOT v_super AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                                  WHERE rolname = 'convert_retention_owner'
                                    AND pg_catalog.pg_has_role(current_user, oid, 'SET')) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'convert_retention_owner') THEN
    CREATE ROLE convert_retention_owner NOLOGIN NOSUPERUSER BYPASSRLS NOREPLICATION;
  END IF;
  GRANT USAGE ON SCHEMA convert TO convert_retention_owner;
  GRANT SELECT (tenant_id, received_at) ON convert.order_receipts TO convert_retention_owner;
  GRANT EXECUTE ON FUNCTION convert.erase_order_records(uuid, text[], integer) TO convert_retention_owner;
  IF NOT v_super THEN
    GRANT CREATE ON SCHEMA convert TO convert_retention_owner;
  END IF;
  ALTER FUNCTION convert.purge_expired_order_receipts(pg_catalog.int4) OWNER TO convert_retention_owner;
  IF NOT v_super THEN
    REVOKE CREATE ON SCHEMA convert FROM convert_retention_owner;
  END IF;
END
$$;
