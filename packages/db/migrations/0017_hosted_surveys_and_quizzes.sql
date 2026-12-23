-- Durable hosted-survey submissions and tenant-scoped guided-selling quiz definitions, both under FORCE RLS.

-- One row per single-use hosted survey link (tenant, token jti). The API claims the row before it stores the answer:
-- 'claimed' holds no answer, 'stored' holds the shopper's answer and is never released, so a link answers once.
CREATE TABLE IF NOT EXISTS convert.hosted_survey_submissions (
  tenant_id   UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  token_jti   TEXT NOT NULL,
  survey_key  TEXT NOT NULL,
  order_id    TEXT,
  status      TEXT NOT NULL CHECK (status IN ('claimed', 'stored')),
  answer_json JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, token_jti),
  CONSTRAINT hosted_survey_submissions_jti_bounded
    CHECK (pg_catalog.char_length(token_jti) BETWEEN 1 AND 128),
  CONSTRAINT hosted_survey_submissions_survey_key_bounded
    CHECK (pg_catalog.char_length(survey_key) BETWEEN 1 AND 128),
  CONSTRAINT hosted_survey_submissions_order_id_bounded
    CHECK (order_id IS NULL OR pg_catalog.char_length(order_id) BETWEEN 1 AND 256),
  CONSTRAINT hosted_survey_submissions_answer_matches_status
    CHECK ((status = 'claimed' AND answer_json IS NULL)
        OR (status = 'stored' AND answer_json IS NOT NULL AND jsonb_typeof(answer_json) = 'object'))
);

CREATE INDEX IF NOT EXISTS idx_convert_hosted_survey_submissions_tenant_order
  ON convert.hosted_survey_submissions (tenant_id, order_id) WHERE order_id IS NOT NULL;

ALTER TABLE convert.hosted_survey_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.hosted_survey_submissions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.hosted_survey_submissions;
CREATE POLICY tenant_isolation ON convert.hosted_survey_submissions
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON convert.hosted_survey_submissions TO convert_app;

-- Published guided-selling quiz definitions, one per (tenant, quiz key). The API validates definition_json against
-- the quiz schema on every read and fails closed, so a malformed row is never served.
CREATE TABLE IF NOT EXISTS convert.quizzes (
  tenant_id       UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  key             TEXT NOT NULL,
  definition_json JSONB NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key),
  CONSTRAINT quizzes_key_bounded CHECK (pg_catalog.char_length(key) BETWEEN 1 AND 128),
  CONSTRAINT quizzes_definition_object CHECK (jsonb_typeof(definition_json) = 'object')
);

ALTER TABLE convert.quizzes ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.quizzes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.quizzes;
CREATE POLICY tenant_isolation ON convert.quizzes
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON convert.quizzes TO convert_app;

-- customers/redact also erases the hosted survey answers recorded against the named orders. Otherwise unchanged from
-- 0016_post_purchase_retention.sql (same signature, owner, grants, lock order and other deletes).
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
  -- Every purchase these orders touch is taken with the per-purchase lock the post-purchase API, orders/create
  -- linking and the retention purge take, before any post-purchase row goes: a listed order id used as a
  -- reference, the checkout and order tokens of its receipts, and the reference of every row recorded under it, with
  -- or without a receipt. convert.lock_post_purchase_references sorts each set it locks. The set is read again under
  -- those locks and any reference linked to these orders meanwhile is locked too, until no new one appears.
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
