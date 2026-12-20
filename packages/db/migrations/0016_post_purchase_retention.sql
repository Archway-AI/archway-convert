-- Retention cleanup for expired post-purchase funnel state and changeset ledger rows: rows written before 0015 that
-- never received an order id, and expired rows written after it.

-- The retention purge reads FORCE RLS tables with row_security = off, so its owner must bypass RLS. Accepted
-- migration roles: SUPERUSER (hands the purge to a new NOLOGIN BYPASSRLS convert_retention_owner), a role with SET on
-- a pre-provisioned NOLOGIN NOSUPERUSER BYPASSRLS convert_retention_owner (hands it to that role), or a managed role
-- with BYPASSRLS (keeps it). This check refuses any other role before anything changes, and the ownership step below
-- refuses a pre-provisioned convert_retention_owner that can log in or is a superuser.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
              WHERE r.rolname = 'convert_retention_owner' AND r.rolbypassrls
                AND NOT r.rolsuper AND NOT r.rolcanlogin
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
-- Each purchase is taken with the per-purchase lock the post-purchase API, orders/create linking and customers/redact
-- take (convert.lock_post_purchase_references in 0015), with pg_try_advisory_xact_lock: a busy purchase is skipped,
-- never waited on, and the scan moves on. Under that lock the purchase is checked again, so a step the API committed
-- just before the lock keeps it. Ledger rows go first, then funnel rows, the order linking and redaction use.
-- The database enforces its own bounds whatever the caller asks for. The cutoff must be at least 24 elapsed hours old
-- (make_interval(hours => 24), not a calendar day, which lasts 23 hours across a spring-forward change), so a live
-- checkout's ledger row can never be purged to reopen a replay window. One sweep batch runs at a time: a concurrent
-- call returns skipped = true at once instead of waiting.
-- has_more reports an expired purchase this batch left behind: one past the batch limit, or one skipped while busy.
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
    SELECT e.tenant_id, e.reference_id, f.n AS funnel_rows, l.n AS ledger_rows
      FROM (SELECT x.tenant_id, x.reference_id FROM convert.post_purchase_funnel_state x
             WHERE x.updated_at < p_cutoff
            UNION
            SELECT x.tenant_id, x.reference_id FROM convert.post_purchase_changeset_ledger x
             WHERE x.signed_at < p_cutoff) e
     CROSS JOIN LATERAL (
       SELECT pg_catalog.count(*)::pg_catalog.int4 AS n, pg_catalog.min(x.updated_at) AS oldest,
              coalesce(pg_catalog.bool_or(x.updated_at >= p_cutoff), false) AS recent
         FROM convert.post_purchase_funnel_state x
        WHERE x.tenant_id = e.tenant_id AND x.reference_id = e.reference_id) f
     CROSS JOIN LATERAL (
       SELECT pg_catalog.count(*)::pg_catalog.int4 AS n, pg_catalog.min(x.signed_at) AS oldest,
              coalesce(pg_catalog.bool_or(x.signed_at >= p_cutoff), false) AS recent
         FROM convert.post_purchase_changeset_ledger x
        WHERE x.tenant_id = e.tenant_id AND x.reference_id = e.reference_id) l
     WHERE NOT f.recent AND NOT l.recent
     ORDER BY LEAST(f.oldest, l.oldest), e.tenant_id, e.reference_id
  LOOP
    IF pg_catalog.cardinality(v_references) > 0
       AND (v_funnel_rows + c.funnel_rows > p_batch_limit OR v_ledger_rows + c.ledger_rows > p_batch_limit) THEN
      v_has_more := true;
      EXIT;
    END IF;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(
             pg_catalog.hashtextextended(c.tenant_id::pg_catalog.text || ':' || c.reference_id, 0)) THEN
      v_has_more := true;
      CONTINUE;
    END IF;
    -- A fresh snapshot, taken under the lock: a step committed before the lock was granted keeps the purchase.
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

  RETURN QUERY SELECT v_deleted_funnel, v_deleted_ledger, false, v_has_more;
END
$$;

REVOKE ALL ON FUNCTION convert.purge_expired_post_purchase_rows(pg_catalog.timestamptz, pg_catalog.int4)
  FROM PUBLIC, convert_app;
-- The worker's login role is a member of convert_workflow_worker. Calling a function in schema convert needs USAGE on
-- the schema. Every table there still forces RLS and grants convert_workflow_worker nothing.
GRANT USAGE ON SCHEMA convert TO convert_workflow_worker;
GRANT EXECUTE ON FUNCTION convert.purge_expired_post_purchase_rows(pg_catalog.timestamptz, pg_catalog.int4)
  TO convert_workflow_worker;

-- Ownership of the purge, by the migration role the check at the top accepted. A SUPERUSER creates
-- convert_retention_owner, a NOLOGIN BYPASSRLS role that can only read and delete the two post-purchase tables, and
-- hands the purge to it. A role with SET on a pre-provisioned NOLOGIN NOSUPERUSER BYPASSRLS convert_retention_owner
-- hands the purge to that role, and refuses one that can log in or is a superuser. That role briefly holds CREATE on
-- schema convert, because ALTER ... OWNER requires it of a non-superuser's new owner. A managed BYPASSRLS role without
-- SET on convert_retention_owner keeps the purge.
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
  IF v_super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'convert_retention_owner') THEN
      CREATE ROLE convert_retention_owner NOLOGIN NOSUPERUSER BYPASSRLS NOREPLICATION;
    END IF;
    ALTER ROLE convert_retention_owner NOSUPERUSER BYPASSRLS NOREPLICATION NOLOGIN;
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
