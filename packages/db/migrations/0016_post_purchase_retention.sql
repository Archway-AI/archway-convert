-- Retention cleanup for expired post-purchase funnel state and changeset ledger rows: rows written before 0015 that
-- never received an order id, and expired rows written after it.

-- The retention purge reads FORCE RLS tables with row_security = off, so its owner must bypass RLS. Accepted
-- migration roles: SUPERUSER (hands the purge to convert_retention_owner, creating that NOLOGIN BYPASSRLS role when it
-- is absent), a role with SET on a pre-provisioned NOLOGIN NOSUPERUSER BYPASSRLS convert_retention_owner (hands it to
-- that role), or a managed role with BYPASSRLS (keeps it). These checks run before anything changes. An existing
-- convert_retention_owner that can log in, is a superuser or lacks BYPASSRLS is refused for every migration role,
-- a superuser included: 0016 never alters an existing role's attributes.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
              WHERE r.rolname = 'convert_retention_owner'
                AND NOT (NOT r.rolsuper AND NOT r.rolcanlogin AND r.rolbypassrls)) THEN
    RAISE EXCEPTION '0016_post_purchase_retention: the existing convert_retention_owner role must be NOLOGIN NOSUPERUSER BYPASSRLS'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
              WHERE r.rolname = 'convert_retention_owner'
                AND pg_catalog.pg_has_role(current_user, r.oid, 'SET')) THEN
    RETURN;
  END IF;
  RAISE EXCEPTION '0016_post_purchase_retention: the migration role must be SUPERUSER, have BYPASSRLS, or hold SET on a NOLOGIN NOSUPERUSER BYPASSRLS convert_retention_owner role'
    USING ERRCODE = '42501';
END
$$;

-- Sweep indexes: oldest rows first across every tenant, and per tenant for the tenant-scoped workflow.
CREATE INDEX IF NOT EXISTS idx_convert_pp_funnel_updated
  ON convert.post_purchase_funnel_state (updated_at);
CREATE INDEX IF NOT EXISTS idx_convert_pp_funnel_tenant_updated
  ON convert.post_purchase_funnel_state (tenant_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_convert_pp_ledger_signed
  ON convert.post_purchase_changeset_ledger (signed_at);
CREATE INDEX IF NOT EXISTS idx_convert_pp_ledger_tenant_signed
  ON convert.post_purchase_changeset_ledger (tenant_id, signed_at);

-- Deletes one batch of expired purchases across every tenant. The unit is a purchase, (tenant_id, reference_id): it is
-- expired only while every funnel row is older than the cutoff by updated_at and every ledger row by signed_at, and it
-- leaves both tables together or not at all, so a batch never splits a purchase.
-- Candidates go oldest first by (oldest row, tenant_id, reference_id). A batch admits purchases in that order while
-- its funnel rows and its ledger rows each stay within p_batch_limit. The first purchase it can lock is always
-- admitted, even with more ledger rows than the limit, so a long funnel never stalls the sweep.
-- Every writer of post-purchase state takes its locks in one order, so no two of them can deadlock:
--   1. the convert.tenants row: FOR SHARE (post-purchase API), FOR KEY SHARE (order linking, customers/redact) or
--      FOR UPDATE (shop/redact);
--   2. the tenant post-purchase advisory lock, 'convert.post_purchase_tenant:' || tenant_id: shared for the API, order
--      linking and customers/redact, exclusive for shop/redact, whose one lock covers every purchase of the shop;
--   3. the per-purchase advisory lock, tenant_id || ':' || reference_id: exclusive (shop/redact does not need it);
--   4. rows: ledger first, then funnel.
-- The purge skips level 1 and only tries levels 2 (shared) and 3 (exclusive), so it never waits for either. A tenant
-- under shop/redact is skipped whole, after one try, and a busy purchase is skipped alone; the scan moves on.
-- Under those locks the purchase is checked again and its rows counted, so a step the API committed after the scan
-- keeps it, and only those live counts decide the batch boundary: a purchase that was refreshed or already deleted
-- neither ends the batch nor counts as left behind.
-- The database enforces its own bounds whatever the caller asks for. The cutoff must be at least 24 elapsed hours old
-- (make_interval(hours => 24), not a calendar day, which lasts 23 hours across a spring-forward change), so a live
-- checkout's ledger row can never be purged to reopen a replay window. One sweep batch runs at a time: a concurrent
-- call returns skipped = true at once instead of waiting.
-- has_more reports an expired purchase this batch left behind: one checked under its lock that would overflow the
-- batch, or one skipped while it or its tenant was busy.
CREATE OR REPLACE FUNCTION convert.purge_expired_post_purchase_rows(
  p_cutoff pg_catalog.timestamptz,
  p_batch_limit pg_catalog.int4 DEFAULT 1000
)
RETURNS TABLE (
  deleted_funnel_rows pg_catalog.int4,
  deleted_ledger_rows pg_catalog.int4,
  skipped pg_catalog.bool,
  has_more pg_catalog.bool
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
AS $$
DECLARE
  v_tenants pg_catalog.uuid[] := '{}';
  v_references pg_catalog.text[] := '{}';
  v_funnel_rows pg_catalog.int4 := 0;
  v_ledger_rows pg_catalog.int4 := 0;
  v_funnel pg_catalog.int4;
  v_ledger pg_catalog.int4;
  v_has_more pg_catalog.bool := false;
  v_skipped_busy pg_catalog.bool := false;
  v_locked_tenants pg_catalog.uuid[] := '{}';
  v_busy_tenants pg_catalog.uuid[] := '{}';
  v_deleted_funnel pg_catalog.int4 := 0;
  v_deleted_ledger pg_catalog.int4 := 0;
  c record;
BEGIN
  IF p_cutoff IS NULL OR p_cutoff > pg_catalog.now() - pg_catalog.make_interval(hours => 24) THEN
    RAISE EXCEPTION 'purge_expired_post_purchase_rows: the cutoff must be at least 24 hours in the past'
      USING ERRCODE = '22023';
  END IF;
  IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 10000 THEN
    RAISE EXCEPTION 'purge_expired_post_purchase_rows: the batch limit must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(7918450319) THEN
    RETURN QUERY SELECT 0::pg_catalog.int4, 0::pg_catalog.int4, true, false;
    RETURN;
  END IF;

  FOR c IN
    SELECT e.tenant_id, e.reference_id
      FROM (SELECT x.tenant_id, x.reference_id FROM convert.post_purchase_funnel_state x
             WHERE x.updated_at < p_cutoff
            UNION
            SELECT x.tenant_id, x.reference_id FROM convert.post_purchase_changeset_ledger x
             WHERE x.signed_at < p_cutoff) e
     CROSS JOIN LATERAL (
       SELECT pg_catalog.min(x.updated_at) AS oldest,
              coalesce(pg_catalog.bool_or(x.updated_at >= p_cutoff), false) AS recent
         FROM convert.post_purchase_funnel_state x
        WHERE x.tenant_id = e.tenant_id AND x.reference_id = e.reference_id) f
     CROSS JOIN LATERAL (
       SELECT pg_catalog.min(x.signed_at) AS oldest,
              coalesce(pg_catalog.bool_or(x.signed_at >= p_cutoff), false) AS recent
         FROM convert.post_purchase_changeset_ledger x
        WHERE x.tenant_id = e.tenant_id AND x.reference_id = e.reference_id) l
     WHERE NOT f.recent AND NOT l.recent
     ORDER BY LEAST(f.oldest, l.oldest), e.tenant_id, e.reference_id
  LOOP
    IF c.tenant_id = ANY (v_busy_tenants) THEN
      v_skipped_busy := true;
      CONTINUE;
    END IF;
    IF c.tenant_id <> ALL (v_locked_tenants) THEN
      IF NOT pg_catalog.pg_try_advisory_xact_lock_shared(
               pg_catalog.hashtextextended('convert.post_purchase_tenant:' || c.tenant_id::pg_catalog.text, 0)) THEN
        v_busy_tenants := v_busy_tenants || c.tenant_id;
        v_skipped_busy := true;
        CONTINUE;
      END IF;
      v_locked_tenants := v_locked_tenants || c.tenant_id;
    END IF;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(
             pg_catalog.hashtextextended(c.tenant_id::pg_catalog.text || ':' || c.reference_id, 0)) THEN
      v_skipped_busy := true;
      CONTINUE;
    END IF;
    -- A fresh snapshot, taken under the lock: a step committed after the scan keeps the purchase.
    CONTINUE WHEN EXISTS (SELECT 1 FROM convert.post_purchase_funnel_state x
                           WHERE x.tenant_id = c.tenant_id AND x.reference_id = c.reference_id
                             AND x.updated_at >= p_cutoff)
               OR EXISTS (SELECT 1 FROM convert.post_purchase_changeset_ledger x
                           WHERE x.tenant_id = c.tenant_id AND x.reference_id = c.reference_id
                             AND x.signed_at >= p_cutoff);
    SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_funnel FROM convert.post_purchase_funnel_state x
     WHERE x.tenant_id = c.tenant_id AND x.reference_id = c.reference_id;
    SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_ledger FROM convert.post_purchase_changeset_ledger x
     WHERE x.tenant_id = c.tenant_id AND x.reference_id = c.reference_id;
    CONTINUE WHEN v_funnel + v_ledger = 0;
    IF pg_catalog.cardinality(v_references) > 0
       AND (v_funnel_rows + v_funnel > p_batch_limit OR v_ledger_rows + v_ledger > p_batch_limit) THEN
      v_has_more := true;
      EXIT;
    END IF;
    v_tenants := v_tenants || c.tenant_id;
    v_references := v_references || c.reference_id;
    v_funnel_rows := v_funnel_rows + v_funnel;
    v_ledger_rows := v_ledger_rows + v_ledger;
  END LOOP;

  IF pg_catalog.cardinality(v_references) > 0 THEN
    DELETE FROM convert.post_purchase_changeset_ledger l
     USING ROWS FROM (pg_catalog.unnest(v_tenants), pg_catalog.unnest(v_references))
           AS d(tenant_id, reference_id)
     WHERE l.tenant_id = d.tenant_id AND l.reference_id = d.reference_id;
    GET DIAGNOSTICS v_deleted_ledger = ROW_COUNT;
    DELETE FROM convert.post_purchase_funnel_state f
     USING ROWS FROM (pg_catalog.unnest(v_tenants), pg_catalog.unnest(v_references))
           AS d(tenant_id, reference_id)
     WHERE f.tenant_id = d.tenant_id AND f.reference_id = d.reference_id;
    GET DIAGNOSTICS v_deleted_funnel = ROW_COUNT;
  END IF;

  RETURN QUERY SELECT v_deleted_funnel, v_deleted_ledger, false, v_has_more OR v_skipped_busy;
END
$$;

REVOKE ALL ON FUNCTION convert.purge_expired_post_purchase_rows(pg_catalog.timestamptz, pg_catalog.int4)
  FROM PUBLIC, convert_app;
-- The worker's login role is a member of convert_workflow_worker. Calling a function in schema convert needs USAGE on
-- the schema. Every table there still forces RLS and grants convert_workflow_worker nothing.
GRANT USAGE ON SCHEMA convert TO convert_workflow_worker;
GRANT EXECUTE ON FUNCTION convert.purge_expired_post_purchase_rows(pg_catalog.timestamptz, pg_catalog.int4)
  TO convert_workflow_worker;

-- orders/create linking (0015's convert.link_post_purchase_orders, same signature, owner and grants) now takes the
-- tenant row and the shared tenant lock before its per-purchase locks. Everything else it does is unchanged.
-- FOR KEY SHARE is the lock a foreign key check on convert.tenants takes: it waits only for shop/redact and the other
-- FOR UPDATE holders, and taking it first means no later insert can wait for the tenant row out of order.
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
  -- Level 1, then level 2, then level 3 of the lock order above.
  PERFORM 1 FROM convert.tenants WHERE tenant_id = p_tenant_id FOR KEY SHARE;
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('convert.post_purchase_tenant:' || p_tenant_id::pg_catalog.text, 0));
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

-- customers/redact (0015's convert.redact_customer_orders, same signature, owner and grants) now takes the tenant row
-- and the shared tenant lock before anything else, and the per-purchase lock of every purchase it erases, including one
-- matched only by its order id or by a listed order id used as its reference, with no receipt. Everything else it does
-- is unchanged.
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

-- Ownership of the purge, by the migration role the checks at the top accepted. A SUPERUSER creates
-- convert_retention_owner when it is absent, a NOLOGIN BYPASSRLS role that can only read and delete the two
-- post-purchase tables, and hands the purge to it; an existing one was validated at the top and is never altered. A
-- role with SET on a pre-provisioned NOLOGIN NOSUPERUSER BYPASSRLS convert_retention_owner hands the purge to that role,
-- which briefly holds CREATE on schema convert, because ALTER ... OWNER requires it of a non-superuser's new owner. A
-- managed BYPASSRLS role without SET on convert_retention_owner keeps the purge.
DO $$
DECLARE
  v_super pg_catalog.bool;
  v_bypass pg_catalog.bool;
  v_can_set pg_catalog.bool;
BEGIN
  SELECT rolsuper, rolbypassrls INTO v_super, v_bypass
    FROM pg_catalog.pg_roles WHERE rolname = current_user;
  v_can_set := EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
                      WHERE r.rolname = 'convert_retention_owner' AND r.rolbypassrls
                        AND pg_catalog.pg_has_role(current_user, r.oid, 'SET'));
  IF NOT v_super AND NOT v_can_set THEN
    IF v_bypass THEN
      RETURN;
    END IF;
    RAISE EXCEPTION '0016_post_purchase_retention: the migration role cannot own the retention purge'
      USING ERRCODE = '42501';
  END IF;
  IF v_super AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'convert_retention_owner') THEN
    CREATE ROLE convert_retention_owner NOLOGIN NOSUPERUSER BYPASSRLS NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                  WHERE rolname = 'convert_retention_owner' AND rolbypassrls AND NOT rolsuper AND NOT rolcanlogin) THEN
    RAISE EXCEPTION '0016_post_purchase_retention: convert_retention_owner must be NOLOGIN NOSUPERUSER BYPASSRLS'
      USING ERRCODE = '42501';
  END IF;
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM convert_retention_owner',
                            pg_catalog.current_database());
  GRANT USAGE ON SCHEMA convert TO convert_retention_owner;
  GRANT SELECT, DELETE ON convert.post_purchase_funnel_state, convert.post_purchase_changeset_ledger
    TO convert_retention_owner;
  IF NOT v_super THEN
    GRANT CREATE ON SCHEMA convert TO convert_retention_owner;
  END IF;
  ALTER FUNCTION convert.purge_expired_post_purchase_rows(pg_catalog.timestamptz, pg_catalog.int4)
    OWNER TO convert_retention_owner;
  IF NOT v_super THEN
    REVOKE CREATE ON SCHEMA convert FROM convert_retention_owner;
  END IF;
END
$$;
