-- Retention cleanup for expired post-purchase funnel state and changeset ledger rows: rows written before 0015 that
-- never received an order id, and expired rows written after it.

-- The retention purge reads FORCE RLS tables with row_security = off, so its owner must bypass RLS. Accepted
-- migration roles: SUPERUSER (hands the purge to a new NOLOGIN BYPASSRLS convert_retention_owner), a role with SET on
-- a pre-provisioned BYPASSRLS convert_retention_owner (hands it to that role), or a managed role with BYPASSRLS (keeps
-- it). This check refuses any other role before anything changes.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
              WHERE r.rolname = 'convert_retention_owner' AND r.rolbypassrls
                AND pg_catalog.pg_has_role(current_user, r.oid, 'SET')) THEN
    RETURN;
  END IF;
  RAISE EXCEPTION '0016_post_purchase_retention: the migration role must be SUPERUSER, have BYPASSRLS, or hold SET on a BYPASSRLS convert_retention_owner role'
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

-- Deletes at most p_batch_limit expired rows from each post-purchase table, across every tenant. A reference leaves
-- both tables together: a row stays while the other table holds a row for the same reference newer than the cutoff.
-- The database enforces its own bounds whatever the caller asks for. The cutoff must be at least 24 hours old, so a
-- live checkout's ledger row can never be purged to reopen a replay window. One sweep runs at a time: a concurrent call
-- returns skipped = true at once instead of waiting.
-- Candidates are read without row locks, because FOR UPDATE needs UPDATE and the owner holds only SELECT and DELETE.
-- Each DELETE checks the age again, so a row a concurrent API transaction refreshes after the read survives.
CREATE OR REPLACE FUNCTION convert.purge_expired_post_purchase_rows(
  p_cutoff pg_catalog.timestamptz,
  p_batch_limit pg_catalog.int4 DEFAULT 1000
)
RETURNS TABLE (
  deleted_funnel_rows pg_catalog.int4,
  deleted_ledger_rows pg_catalog.int4,
  skipped pg_catalog.bool
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
AS $$
DECLARE
  v_deleted_funnel pg_catalog.int4 := 0;
  v_deleted_ledger pg_catalog.int4 := 0;
BEGIN
  IF p_cutoff IS NULL OR p_cutoff > pg_catalog.now() - pg_catalog.make_interval(days => 1) THEN
    RAISE EXCEPTION 'purge_expired_post_purchase_rows: the cutoff must be at least 24 hours in the past'
      USING ERRCODE = '22023';
  END IF;
  IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 10000 THEN
    RAISE EXCEPTION 'purge_expired_post_purchase_rows: the batch limit must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(7918450319) THEN
    RETURN QUERY SELECT 0::pg_catalog.int4, 0::pg_catalog.int4, true;
    RETURN;
  END IF;

  WITH doomed AS (
    SELECT f.tenant_id, f.reference_id
      FROM convert.post_purchase_funnel_state f
     WHERE f.updated_at < p_cutoff
       AND NOT EXISTS (
         SELECT 1 FROM convert.post_purchase_changeset_ledger l
          WHERE l.tenant_id = f.tenant_id AND l.reference_id = f.reference_id
            AND l.signed_at >= p_cutoff)
     ORDER BY f.updated_at ASC
     LIMIT p_batch_limit
  )
  DELETE FROM convert.post_purchase_funnel_state f
   USING doomed d
   WHERE f.tenant_id = d.tenant_id AND f.reference_id = d.reference_id
     AND f.updated_at < p_cutoff;
  GET DIAGNOSTICS v_deleted_funnel = ROW_COUNT;

  WITH doomed AS (
    SELECT l.tenant_id, l.reference_id, l.funnel_key, l.step_key
      FROM convert.post_purchase_changeset_ledger l
     WHERE l.signed_at < p_cutoff
       AND NOT EXISTS (
         SELECT 1 FROM convert.post_purchase_funnel_state f
          WHERE f.tenant_id = l.tenant_id AND f.reference_id = l.reference_id
            AND f.updated_at >= p_cutoff)
     ORDER BY l.signed_at ASC
     LIMIT p_batch_limit
  )
  DELETE FROM convert.post_purchase_changeset_ledger l
   USING doomed d
   WHERE l.tenant_id = d.tenant_id AND l.reference_id = d.reference_id
     AND l.funnel_key = d.funnel_key AND l.step_key = d.step_key
     AND l.signed_at < p_cutoff;
  GET DIAGNOSTICS v_deleted_ledger = ROW_COUNT;

  RETURN QUERY SELECT v_deleted_funnel, v_deleted_ledger, false;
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
-- hands the purge to it. A role with SET on a pre-provisioned BYPASSRLS convert_retention_owner hands the purge to that
-- role. That role briefly holds CREATE on schema convert, because ALTER ... OWNER requires it of a non-superuser's
-- new owner. A managed BYPASSRLS role without SET on convert_retention_owner keeps the purge.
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
                  WHERE rolname = 'convert_retention_owner' AND rolbypassrls AND NOT rolsuper) THEN
    RAISE EXCEPTION '0016_post_purchase_retention: convert_retention_owner must be NOSUPERUSER BYPASSRLS'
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
