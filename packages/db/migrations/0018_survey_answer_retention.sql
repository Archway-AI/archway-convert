-- Deletes survey answers, survey views and hosted survey submissions 13 months after they were recorded, across every
-- tenant. The period is fixed here, so no caller can shorten it.

-- The same ownership rules as 0016: the purge reads FORCE RLS tables, so its owner must bypass RLS.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles
              WHERE rolname = 'convert_retention_owner'
                AND (rolsuper OR rolcanlogin OR NOT rolbypassrls)) THEN
    RAISE EXCEPTION '0018_survey_answer_retention: the existing convert_retention_owner role must be NOLOGIN NOSUPERUSER BYPASSRLS'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                  WHERE rolname = current_user AND (rolsuper OR rolbypassrls))
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                      WHERE rolname = 'convert_retention_owner'
                        AND pg_catalog.pg_has_role(current_user, oid, 'SET')) THEN
    RAISE EXCEPTION '0018_survey_answer_retention: the migration role must be SUPERUSER, have BYPASSRLS, or hold SET on convert_retention_owner'
      USING ERRCODE = '42501';
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_convert_survey_responses_submitted
  ON convert.survey_responses (submitted_at);
CREATE INDEX IF NOT EXISTS idx_convert_survey_impressions_impressed
  ON convert.survey_impressions (impressed_at);
CREATE INDEX IF NOT EXISTS idx_convert_hosted_survey_submissions_created
  ON convert.hosted_survey_submissions (created_at);

-- Deletes up to p_batch_limit expired rows from each table and returns how many it deleted in total. The owner may only
-- read and delete, so it takes no row locks first; the worker's lock timeout bounds any wait.
CREATE OR REPLACE FUNCTION convert.purge_expired_survey_answers(p_batch_limit pg_catalog.int4 DEFAULT 1000)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
AS $$
DECLARE
  v_cutoff CONSTANT pg_catalog.timestamptz := pg_catalog.now() - pg_catalog.make_interval(months => 13);
  v_count pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 10000 THEN
    RAISE EXCEPTION 'purge_expired_survey_answers: the batch limit must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM convert.survey_responses WHERE response_id IN (
    SELECT response_id FROM convert.survey_responses WHERE submitted_at < v_cutoff
     ORDER BY submitted_at LIMIT p_batch_limit);
  GET DIAGNOSTICS v_total = ROW_COUNT;

  DELETE FROM convert.survey_impressions WHERE impression_id IN (
    SELECT impression_id FROM convert.survey_impressions WHERE impressed_at < v_cutoff
     ORDER BY impressed_at LIMIT p_batch_limit);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM convert.hosted_survey_submissions WHERE (tenant_id, token_jti) IN (
    SELECT tenant_id, token_jti FROM convert.hosted_survey_submissions WHERE created_at < v_cutoff
     ORDER BY created_at LIMIT p_batch_limit);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_total + v_count;
END
$$;

REVOKE ALL ON FUNCTION convert.purge_expired_survey_answers(pg_catalog.int4) FROM PUBLIC, convert_app;
GRANT EXECUTE ON FUNCTION convert.purge_expired_survey_answers(pg_catalog.int4) TO convert_workflow_worker;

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
  GRANT SELECT, DELETE ON convert.survey_responses TO convert_retention_owner;
  GRANT SELECT, DELETE ON convert.survey_impressions TO convert_retention_owner;
  GRANT SELECT, DELETE ON convert.hosted_survey_submissions TO convert_retention_owner;
  IF NOT v_super THEN
    GRANT CREATE ON SCHEMA convert TO convert_retention_owner;
  END IF;
  ALTER FUNCTION convert.purge_expired_survey_answers(pg_catalog.int4) OWNER TO convert_retention_owner;
  IF NOT v_super THEN
    REVOKE CREATE ON SCHEMA convert FROM convert_retention_owner;
  END IF;
END
$$;
