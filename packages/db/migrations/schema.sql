SET statement_timeout = 0;
SET lock_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

CREATE SCHEMA convert;

CREATE FUNCTION convert.current_tenant_id() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT public.archway_tenant_id()
$$;

CREATE FUNCTION convert.guard_workspace_insert() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF NEW.workspace_id = public.archway_tenant_id() THEN
    IF TG_ARGV[0] = 'survey_impressions' THEN
      BEGIN
        PERFORM 1
          FROM convert.survey_impressions
         WHERE workspace_id = NEW.workspace_id
           AND survey_key = NEW.survey_key
           AND order_id = NEW.order_id
         FOR KEY SHARE NOWAIT;
        IF FOUND THEN
          RETURN NEW;
        END IF;
      EXCEPTION
        WHEN lock_not_available THEN
          -- A concurrent delete or key update holds the row lock. Serialize the claim below.
          NULL;
      END;
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
        'convert.survey_impressions:' ||
        pg_catalog.jsonb_build_array(NEW.workspace_id, NEW.survey_key, NEW.order_id)::pg_catalog.text, 0));
    ELSIF TG_ARGV[0] = '25002' THEN
      -- Both exposure writers visit experiments in "C" order. One guard per experiment
      -- lets unrelated promos proceed and keeps bulk lock usage independent of subject count.
      PERFORM pg_catalog.pg_advisory_xact_lock(
        TG_ARGV[0]::pg_catalog.int4,
        pg_catalog.hashtext(NEW.workspace_id::pg_catalog.text || ':' || NEW.experiment_key));
    ELSE
      PERFORM pg_catalog.pg_advisory_xact_lock(
        TG_ARGV[0]::pg_catalog.int4, pg_catalog.hashtext(NEW.workspace_id::pg_catalog.text));
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION convert.is_shopify_shop_claimed_by_other_tenant(p_tenant_id uuid, p_shop_domain text) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    SET row_security TO 'off'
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
        ON t.workspace_id = hc.workspace_id
       AND t.host = hc.host
       AND t.deployment = hc.deployment
     WHERE hc.host = 'shopify'
       AND hc.status = 'active'
       AND hc.shop_domain IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(hc.shop_domain, E' \t\n\r\f\x0B')) = v_domain
       AND t.host = 'shopify'
       AND t.status = 'active'
       AND t.workspace_id <> p_tenant_id
  );
END
$$;

CREATE FUNCTION convert.link_post_purchase_orders(p_tenant_id uuid, p_reference_ids text[], p_order_ids text[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    AS $$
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
  PERFORM 1 FROM convert.tenants WHERE workspace_id = p_tenant_id FOR KEY SHARE;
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
   WHERE l.workspace_id = p_tenant_id AND l.reference_id = k.reference_id
     AND (l.order_id IS NULL OR pg_catalog.btrim(l.order_id, E' \t\n\r\f\x0B') = '');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  UPDATE convert.post_purchase_funnel_state f
     SET order_id = k.order_id, updated_at = pg_catalog.now()
    FROM (SELECT DISTINCT ON (u.reference_id) u.reference_id, pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') AS order_id
            FROM unnest(p_reference_ids, p_order_ids) WITH ORDINALITY AS u(reference_id, order_id, n)
           WHERE pg_catalog.btrim(u.reference_id, E' \t\n\r\f\x0B') <> '' AND pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') <> ''
           ORDER BY u.reference_id, u.n) k
   WHERE f.workspace_id = p_tenant_id AND f.reference_id = k.reference_id
     AND (f.order_id IS NULL OR pg_catalog.btrim(f.order_id, E' \t\n\r\f\x0B') = '');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  RETURN v_total;
END
$$;

CREATE FUNCTION convert.lock_post_purchase_references(p_tenant_id uuid, p_reference_ids text[]) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    AS $$
  SELECT pg_catalog.count(pg_catalog.pg_advisory_xact_lock(
           pg_catalog.hashtextextended(p_tenant_id::pg_catalog.text || ':' || r.id, 0)))
    FROM (SELECT DISTINCT u.id FROM pg_catalog.unnest(p_reference_ids) AS u(id)
           WHERE u.id IS NOT NULL ORDER BY u.id) r;
$$;

CREATE FUNCTION convert.mark_snapshot_changed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  revision pg_catalog.int8 := pg_catalog.pg_current_xact_id()::pg_catalog.text::pg_catalog.int8;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    UPDATE convert.tenants SET snapshot_revision = revision
      WHERE workspace_id = NEW.workspace_id AND snapshot_revision <> revision;
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.workspace_id <> NEW.workspace_id) THEN
    UPDATE convert.tenants SET snapshot_revision = revision
      WHERE workspace_id = OLD.workspace_id AND snapshot_revision <> revision;
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION convert.notify_snapshot_changed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_catalog.pg_notify('convert_snapshot_changed', OLD.workspace_id::pg_catalog.text);
  ELSE
    PERFORM pg_catalog.pg_notify('convert_snapshot_changed', NEW.workspace_id::pg_catalog.text);
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION convert.purge_expired_post_purchase_rows(p_cutoff timestamp with time zone, p_batch_limit integer DEFAULT 1000) RETURNS TABLE(deleted_funnel_rows integer, deleted_ledger_rows integer, skipped boolean, has_more boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    SET row_security TO 'off'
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
    SELECT e.workspace_id, e.reference_id
      FROM (SELECT x.workspace_id, x.reference_id FROM convert.post_purchase_funnel_state x
             WHERE x.updated_at < p_cutoff
            UNION
            SELECT x.workspace_id, x.reference_id FROM convert.post_purchase_changeset_ledger x
             WHERE x.signed_at < p_cutoff) e
     CROSS JOIN LATERAL (
       SELECT pg_catalog.min(x.updated_at) AS oldest,
              coalesce(pg_catalog.bool_or(x.updated_at >= p_cutoff), false) AS recent
         FROM convert.post_purchase_funnel_state x
        WHERE x.workspace_id = e.workspace_id AND x.reference_id = e.reference_id) f
     CROSS JOIN LATERAL (
       SELECT pg_catalog.min(x.signed_at) AS oldest,
              coalesce(pg_catalog.bool_or(x.signed_at >= p_cutoff), false) AS recent
         FROM convert.post_purchase_changeset_ledger x
        WHERE x.workspace_id = e.workspace_id AND x.reference_id = e.reference_id) l
     WHERE NOT f.recent AND NOT l.recent
     ORDER BY LEAST(f.oldest, l.oldest), e.workspace_id, e.reference_id
  LOOP
    IF c.workspace_id = ANY (v_busy_tenants) THEN
      v_skipped_busy := true;
      CONTINUE;
    END IF;
    IF c.workspace_id <> ALL (v_locked_tenants) THEN
      IF NOT pg_catalog.pg_try_advisory_xact_lock_shared(
               pg_catalog.hashtextextended('convert.post_purchase_tenant:' || c.workspace_id::pg_catalog.text, 0)) THEN
        v_busy_tenants := v_busy_tenants || c.workspace_id;
        v_skipped_busy := true;
        CONTINUE;
      END IF;
      v_locked_tenants := v_locked_tenants || c.workspace_id;
    END IF;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(
             pg_catalog.hashtextextended(c.workspace_id::pg_catalog.text || ':' || c.reference_id, 0)) THEN
      v_skipped_busy := true;
      CONTINUE;
    END IF;
    -- A fresh snapshot, taken under the lock: a step committed after the scan keeps the purchase.
    CONTINUE WHEN EXISTS (SELECT 1 FROM convert.post_purchase_funnel_state x
                           WHERE x.workspace_id = c.workspace_id AND x.reference_id = c.reference_id
                             AND x.updated_at >= p_cutoff)
               OR EXISTS (SELECT 1 FROM convert.post_purchase_changeset_ledger x
                           WHERE x.workspace_id = c.workspace_id AND x.reference_id = c.reference_id
                             AND x.signed_at >= p_cutoff);
    SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_funnel FROM convert.post_purchase_funnel_state x
     WHERE x.workspace_id = c.workspace_id AND x.reference_id = c.reference_id;
    SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_ledger FROM convert.post_purchase_changeset_ledger x
     WHERE x.workspace_id = c.workspace_id AND x.reference_id = c.reference_id;
    CONTINUE WHEN v_funnel + v_ledger = 0;
    IF pg_catalog.cardinality(v_references) > 0
       AND (v_funnel_rows + v_funnel > p_batch_limit OR v_ledger_rows + v_ledger > p_batch_limit) THEN
      v_has_more := true;
      EXIT;
    END IF;
    v_tenants := v_tenants || c.workspace_id;
    v_references := v_references || c.reference_id;
    v_funnel_rows := v_funnel_rows + v_funnel;
    v_ledger_rows := v_ledger_rows + v_ledger;
  END LOOP;

  IF pg_catalog.cardinality(v_references) > 0 THEN
    DELETE FROM convert.post_purchase_changeset_ledger l
     USING ROWS FROM (pg_catalog.unnest(v_tenants), pg_catalog.unnest(v_references))
           AS d(workspace_id, reference_id)
     WHERE l.workspace_id = d.workspace_id AND l.reference_id = d.reference_id;
    GET DIAGNOSTICS v_deleted_ledger = ROW_COUNT;
    DELETE FROM convert.post_purchase_funnel_state f
     USING ROWS FROM (pg_catalog.unnest(v_tenants), pg_catalog.unnest(v_references))
           AS d(workspace_id, reference_id)
     WHERE f.workspace_id = d.workspace_id AND f.reference_id = d.reference_id;
    GET DIAGNOSTICS v_deleted_funnel = ROW_COUNT;
  END IF;

  RETURN QUERY SELECT v_deleted_funnel, v_deleted_ledger, false, v_has_more OR v_skipped_busy;
END
$$;

CREATE FUNCTION convert.purge_expired_survey_answers(p_batch_limit integer DEFAULT 1000) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    SET row_security TO 'off'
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

  DELETE FROM convert.hosted_survey_submissions WHERE (workspace_id, token_jti) IN (
    SELECT workspace_id, token_jti FROM convert.hosted_survey_submissions WHERE created_at < v_cutoff
     ORDER BY created_at LIMIT p_batch_limit);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_total + v_count;
END
$$;

CREATE FUNCTION convert.redact_customer_orders(p_tenant_id uuid, p_order_ids text[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    AS $_$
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
  PERFORM 1 FROM convert.tenants WHERE workspace_id = p_tenant_id FOR KEY SHARE;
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
  INSERT INTO convert.redacted_orders (workspace_id, order_id_hash)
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
  ON CONFLICT (workspace_id, order_id_hash) DO NOTHING;

  DELETE FROM convert.survey_responses
   WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.survey_impressions
   WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.hosted_survey_submissions
   WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  -- Match the exposure lock order used by renders and attribution to avoid deadlocks.
  WITH locked AS MATERIALIZED (
    SELECT exposure_id
      FROM convert.experiment_exposures
     WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids)
     ORDER BY experiment_key COLLATE "C", subject_token_hash COLLATE "C"
     FOR UPDATE
  )
  DELETE FROM convert.experiment_exposures AS e
   USING locked
   WHERE e.workspace_id = p_tenant_id AND e.exposure_id = locked.exposure_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  v_locked := '{}';
  LOOP
    SELECT pg_catalog.array_agg(DISTINCT t.token)
      INTO v_tokens
      FROM convert.order_receipts r
     CROSS JOIN LATERAL (VALUES (r.checkout_token), (r.order_token)) AS t(token)
     WHERE r.workspace_id = p_tenant_id AND r.order_id = ANY (v_order_ids) AND t.token IS NOT NULL;
    SELECT pg_catalog.array_agg(DISTINCT m.id)
      INTO v_references
      FROM (
        SELECT o.id FROM pg_catalog.unnest(v_order_ids) AS o(id)
        UNION ALL
        SELECT t.id FROM pg_catalog.unnest(coalesce(v_tokens, '{}')) AS t(id)
        UNION ALL
        SELECT l.reference_id FROM convert.post_purchase_changeset_ledger l
         WHERE l.workspace_id = p_tenant_id AND l.order_id = ANY (v_order_ids)
        UNION ALL
        SELECT f.reference_id FROM convert.post_purchase_funnel_state f
         WHERE f.workspace_id = p_tenant_id AND f.order_id = ANY (v_order_ids)
      ) m(id);
    EXIT WHEN v_references <@ v_locked;
    PERFORM convert.lock_post_purchase_references(p_tenant_id, v_references);
    v_locked := v_locked || v_references;
  END LOOP;

  DELETE FROM convert.order_receipts
   WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_receipts = ROW_COUNT;
  v_total := v_total + v_receipts;

  -- Ledger rows first, then funnel rows, the order every post-purchase writer and the retention purge use.
  DELETE FROM convert.post_purchase_changeset_ledger
   WHERE workspace_id = p_tenant_id AND reference_id = ANY (v_references);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.post_purchase_funnel_state
   WHERE workspace_id = p_tenant_id AND reference_id = ANY (v_references);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  IF v_receipts > 0 THEN
    INSERT INTO convert.tenant_order_counters AS c
      (workspace_id, order_count, next_copurchase_refresh_at_order, copurchase_rebuild_required)
    SELECT p_tenant_id, n, n + 1, true
      FROM (SELECT pg_catalog.count(*) AS n FROM convert.order_receipts WHERE workspace_id = p_tenant_id) remaining
    ON CONFLICT (workspace_id) DO UPDATE
       SET order_count = excluded.order_count,
           next_copurchase_refresh_at_order = excluded.next_copurchase_refresh_at_order,
           copurchase_rebuild_required = true,
           updated_at = pg_catalog.now();
    DELETE FROM convert.copurchase_edges WHERE workspace_id = p_tenant_id;
    DELETE FROM convert.copurchase_product_counts WHERE workspace_id = p_tenant_id;
    DELETE FROM convert.copurchase_variant_counts WHERE workspace_id = p_tenant_id;
  END IF;

  INSERT INTO convert.gdpr_redaction_audit (workspace_id, deleted_receipt_count, redaction_kind)
  VALUES (p_tenant_id, v_receipts, 'customer');
  RETURN v_total;
END
$_$;

CREATE FUNCTION convert.redact_tenant_order_receipts(p_tenant_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    AS $$
DECLARE
  deleted_count pg_catalog.int4;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'redact_tenant_order_receipts: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM convert.tenants WHERE workspace_id = p_tenant_id AND status = 'uninstalled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'redact_tenant_order_receipts: tenant is not uninstalled'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM convert.order_receipts WHERE workspace_id = p_tenant_id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  INSERT INTO convert.gdpr_redaction_audit (workspace_id, deleted_receipt_count)
  VALUES (p_tenant_id, deleted_count);
  RETURN deleted_count;
END
$$;

CREATE FUNCTION convert.redact_tenant_shop_data(p_tenant_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    AS $$
DECLARE
  v_count pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'redact_tenant_shop_data: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM convert.tenants WHERE workspace_id = p_tenant_id AND status = 'uninstalled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'redact_tenant_shop_data: tenant is not uninstalled'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM convert.config_apply_receipts WHERE workspace_id = p_tenant_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.redacted_orders WHERE workspace_id = p_tenant_id;
  IF pg_catalog.to_regclass('public.workflow_runs') IS NOT NULL THEN
    DELETE FROM public.workflow_runs WHERE workspace_id = p_tenant_id::pg_catalog.text;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_total := v_total + v_count;
  END IF;
  UPDATE convert.config_audit_log
     SET actor = 'redacted', profile_digest = 'redacted', summary_json = '{"redacted": true}'::pg_catalog.jsonb
   WHERE workspace_id = p_tenant_id
     AND (actor IS DISTINCT FROM 'redacted'
          OR profile_digest IS DISTINCT FROM 'redacted'
          OR summary_json IS DISTINCT FROM '{"redacted": true}'::pg_catalog.jsonb);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  RETURN v_total;
END
$$;

CREATE FUNCTION convert.resolve_active_shopify_tenant(p_shop_domain text) RETURNS uuid
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'convert', 'pg_temp'
    SET row_security TO 'off'
    AS $$
DECLARE
  v_domain pg_catalog.text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_shop_domain, ''), E' \t\n\r\f\x0B'));
  v_tenant_id pg_catalog.uuid;
BEGIN
  IF v_domain = '' THEN
    RETURN NULL;
  END IF;
  WITH matched AS (
    SELECT t.workspace_id
      FROM convert.host_connections hc
      JOIN convert.tenants t
        ON t.workspace_id = hc.workspace_id
       AND t.host = hc.host
       AND t.deployment = hc.deployment
     WHERE hc.host = 'shopify'
       AND hc.status = 'active'
       AND hc.shop_domain IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(hc.shop_domain, E' \t\n\r\f\x0B')) = v_domain
       AND t.host = 'shopify'
       AND t.status = 'active'
     LIMIT 2
  )
  SELECT CASE WHEN count(*) = 1 THEN (pg_catalog.array_agg(workspace_id))[1] ELSE NULL END
    INTO v_tenant_id
    FROM matched;
  RETURN v_tenant_id;
END
$$;

CREATE FUNCTION convert.sync_experiment_exposures_rollup_del() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_key_count pg_catalog.int8 := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM old_rows) THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*) INTO v_key_count
  FROM (
    SELECT DISTINCT
      e.workspace_id,
      e.experiment_key,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM old_rows e
  ) d;

  IF v_key_count > 64 THEN
    -- Bulk deletes (such as shop/redact spanning 10k+ experiment-days) acquire one exclusive tenant rollup lock
    -- instead of thousands of per-day advisory locks that could exhaust PostgreSQL's shared lock table (53200).
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.workspace_id FROM old_rows e ORDER BY e.workspace_id) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.workspace_id FROM old_rows e ORDER BY e.workspace_id) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.workspace_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT DISTINCT
          e.workspace_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM old_rows e
      ) k
      ORDER BY k.workspace_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  WITH deltas AS (
    SELECT
      e.workspace_id,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
      e.experiment_key,
      e.variant_key,
      e.currency_code,
      CASE WHEN e.converted_at IS NOT NULL
           THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
      CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
      pg_catalog.count(*)::pg_catalog.int8 AS d_exposures,
      pg_catalog.count(e.converted_at)::pg_catalog.int8 AS d_orders,
      coalesce(
        pg_catalog.sum(e.attributed_revenue_cents) FILTER (WHERE e.converted_at IS NOT NULL),
        0
      )::pg_catalog.numeric AS d_revenue,
      coalesce(
        pg_catalog.sum(
          e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric
        ) FILTER (WHERE e.converted_at IS NOT NULL),
        0
      )::pg_catalog.numeric AS d_squares
    FROM old_rows e
    GROUP BY 1, 2, 3, 4, 5, 6, 7
  ), locked AS (
    SELECT
      r.workspace_id,
      r.rollup_date,
      r.experiment_key,
      r.variant_key,
      r.currency_code,
      r.conversion_currency,
      r.unit_verified,
      d.d_exposures,
      d.d_orders,
      d.d_revenue,
      d.d_squares
    FROM convert.experiment_exposures_rollup_daily r
    JOIN deltas d
      ON r.workspace_id = d.workspace_id
     AND r.rollup_date = d.rollup_date
     AND r.experiment_key = d.experiment_key
     AND r.variant_key = d.variant_key
     AND r.currency_code IS NOT DISTINCT FROM d.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM d.conversion_currency
     AND r.unit_verified = d.unit_verified
    ORDER BY
      r.workspace_id,
      r.rollup_date,
      r.experiment_key COLLATE "C",
      r.variant_key COLLATE "C",
      r.currency_code COLLATE "C" NULLS FIRST,
      r.conversion_currency COLLATE "C" NULLS FIRST,
      r.unit_verified
    FOR UPDATE OF r
  )
  UPDATE convert.experiment_exposures_rollup_daily r
     SET exposures = r.exposures - l.d_exposures,
         orders = r.orders - l.d_orders,
         revenue_cents = r.revenue_cents - l.d_revenue,
         sum_sq_revenue_cents = r.sum_sq_revenue_cents - l.d_squares
    FROM locked l
   WHERE r.workspace_id = l.workspace_id
     AND r.rollup_date = l.rollup_date
     AND r.experiment_key = l.experiment_key
     AND r.variant_key = l.variant_key
     AND r.currency_code IS NOT DISTINCT FROM l.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM l.conversion_currency
     AND r.unit_verified = l.unit_verified;

  RETURN NULL;
END
$$;

CREATE FUNCTION convert.sync_experiment_exposures_rollup_ins() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_key_count pg_catalog.int8 := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM new_rows) THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*) INTO v_key_count
  FROM (
    SELECT DISTINCT
      e.workspace_id,
      e.experiment_key,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM new_rows e
  ) d;

  IF v_key_count > 64 THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.workspace_id FROM new_rows e ORDER BY e.workspace_id) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.workspace_id FROM new_rows e ORDER BY e.workspace_id) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.workspace_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT DISTINCT
          e.workspace_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM new_rows e
      ) k
      ORDER BY k.workspace_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  INSERT INTO convert.experiment_exposures_rollup_daily (
    workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency,
    unit_verified, exposures, orders, revenue_cents, sum_sq_revenue_cents
  )
  SELECT
    s.workspace_id,
    s.rollup_date,
    s.experiment_key,
    s.variant_key,
    s.currency_code,
    s.conversion_currency,
    s.unit_verified,
    s.exposures,
    s.orders,
    s.revenue_cents,
    s.sum_sq_revenue_cents
  FROM (
    SELECT
      e.workspace_id,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
      e.experiment_key,
      e.variant_key,
      e.currency_code,
      CASE WHEN e.converted_at IS NOT NULL
           THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
      CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
      pg_catalog.count(*)::pg_catalog.int8 AS exposures,
      pg_catalog.count(e.converted_at)::pg_catalog.int8 AS orders,
      coalesce(
        pg_catalog.sum(e.attributed_revenue_cents) FILTER (WHERE e.converted_at IS NOT NULL),
        0
      )::pg_catalog.numeric AS revenue_cents,
      coalesce(
        pg_catalog.sum(
          e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric
        ) FILTER (WHERE e.converted_at IS NOT NULL),
        0
      )::pg_catalog.numeric AS sum_sq_revenue_cents
    FROM new_rows e
    GROUP BY 1, 2, 3, 4, 5, 6, 7
  ) s
  ORDER BY
    s.workspace_id,
    s.rollup_date,
    s.experiment_key COLLATE "C",
    s.variant_key COLLATE "C",
    s.currency_code COLLATE "C" NULLS FIRST,
    s.conversion_currency COLLATE "C" NULLS FIRST,
    s.unit_verified
  ON CONFLICT ON CONSTRAINT uq_convert_exp_exposures_rollup_daily_workspace
  DO UPDATE SET
    exposures = convert.experiment_exposures_rollup_daily.exposures + EXCLUDED.exposures,
    orders = convert.experiment_exposures_rollup_daily.orders + EXCLUDED.orders,
    revenue_cents = convert.experiment_exposures_rollup_daily.revenue_cents + EXCLUDED.revenue_cents,
    sum_sq_revenue_cents = convert.experiment_exposures_rollup_daily.sum_sq_revenue_cents + EXCLUDED.sum_sq_revenue_cents;
  RETURN NULL;
END
$$;

CREATE FUNCTION convert.sync_experiment_exposures_rollup_upd() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_has_deltas pg_catalog.bool := false;
  v_key_count  pg_catalog.int8 := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM new_rows) THEN
    RETURN NULL;
  END IF;

  -- Skip advisory locking and rollup writes completely for updates that leave every rollup bucket unchanged (e.g. order_id-only backfills).
  SELECT EXISTS (
    SELECT 1
    FROM (
      SELECT
        e.workspace_id,
        pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
        e.experiment_key,
        e.variant_key,
        e.currency_code,
        CASE WHEN e.converted_at IS NOT NULL
             THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
        CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
        (-1)::pg_catalog.int8 AS d_exposures,
        (CASE WHEN e.converted_at IS NOT NULL THEN -1 ELSE 0 END)::pg_catalog.int8 AS d_orders,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN -(e.attributed_revenue_cents::pg_catalog.numeric) ELSE 0::pg_catalog.numeric END) AS d_revenue,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN -(e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric)
              ELSE 0::pg_catalog.numeric END) AS d_squares
      FROM old_rows e
      UNION ALL
      SELECT
        e.workspace_id,
        pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
        e.experiment_key,
        e.variant_key,
        e.currency_code,
        CASE WHEN e.converted_at IS NOT NULL
             THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
        CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
        1::pg_catalog.int8 AS d_exposures,
        (CASE WHEN e.converted_at IS NOT NULL THEN 1 ELSE 0 END)::pg_catalog.int8 AS d_orders,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN e.attributed_revenue_cents::pg_catalog.numeric ELSE 0::pg_catalog.numeric END) AS d_revenue,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric
              ELSE 0::pg_catalog.numeric END) AS d_squares
      FROM new_rows e
    ) s
    GROUP BY
      s.workspace_id,
      s.rollup_date,
      s.experiment_key,
      s.variant_key,
      s.currency_code,
      s.conversion_currency,
      s.unit_verified
    HAVING pg_catalog.sum(d_exposures) <> 0
        OR pg_catalog.sum(d_orders) <> 0
        OR pg_catalog.sum(d_revenue) <> 0
        OR pg_catalog.sum(d_squares) <> 0
  ) INTO v_has_deltas;

  IF NOT v_has_deltas THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*) INTO v_key_count
  FROM (
    SELECT e.workspace_id, e.experiment_key, pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM old_rows e
    UNION
    SELECT e.workspace_id, e.experiment_key, pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM new_rows e
  ) d;

  IF v_key_count > 64 THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id
      FROM (SELECT e.workspace_id FROM old_rows e UNION SELECT e.workspace_id FROM new_rows e) k
      ORDER BY k.workspace_id
    ) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id
      FROM (SELECT e.workspace_id FROM old_rows e UNION SELECT e.workspace_id FROM new_rows e) k
      ORDER BY k.workspace_id
    ) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.workspace_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT
          e.workspace_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM old_rows e
        UNION
        SELECT
          e.workspace_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM new_rows e
      ) k
      ORDER BY k.workspace_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  -- Seed any new destination buckets missing from the rollup table so the sorted FOR UPDATE below locks all buckets uniformly.
  INSERT INTO convert.experiment_exposures_rollup_daily (
    workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency,
    unit_verified, exposures, orders, revenue_cents, sum_sq_revenue_cents
  )
  SELECT
    s.workspace_id,
    s.rollup_date,
    s.experiment_key,
    s.variant_key,
    s.currency_code,
    s.conversion_currency,
    s.unit_verified,
    0::pg_catalog.int8,
    0::pg_catalog.int8,
    0::pg_catalog.numeric,
    0::pg_catalog.numeric
  FROM (
    SELECT DISTINCT
      e.workspace_id,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
      e.experiment_key,
      e.variant_key,
      e.currency_code,
      CASE WHEN e.converted_at IS NOT NULL
           THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
      CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified
    FROM new_rows e
    WHERE NOT EXISTS (
      SELECT 1
        FROM convert.experiment_exposures_rollup_daily r
       WHERE r.workspace_id = e.workspace_id
         AND r.rollup_date = pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date
         AND r.experiment_key = e.experiment_key
         AND r.variant_key = e.variant_key
         AND r.currency_code IS NOT DISTINCT FROM e.currency_code
         AND r.conversion_currency IS NOT DISTINCT FROM (
           CASE WHEN e.converted_at IS NOT NULL
                THEN coalesce(e.attributed_currency_code, e.currency_code) END
         )
         AND r.unit_verified = (
           CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END
         )
    )
  ) s
  ORDER BY
    s.workspace_id,
    s.rollup_date,
    s.experiment_key COLLATE "C",
    s.variant_key COLLATE "C",
    s.currency_code COLLATE "C" NULLS FIRST,
    s.conversion_currency COLLATE "C" NULLS FIRST,
    s.unit_verified
  ON CONFLICT ON CONSTRAINT uq_convert_exp_exposures_rollup_daily_workspace DO NOTHING;

  WITH deltas AS (
    SELECT
      workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified,
      pg_catalog.sum(d_exposures)::pg_catalog.int8 AS d_exposures,
      pg_catalog.sum(d_orders)::pg_catalog.int8 AS d_orders,
      pg_catalog.sum(d_revenue)::pg_catalog.numeric AS d_revenue,
      pg_catalog.sum(d_squares)::pg_catalog.numeric AS d_squares
    FROM (
      SELECT
        e.workspace_id,
        pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
        e.experiment_key,
        e.variant_key,
        e.currency_code,
        CASE WHEN e.converted_at IS NOT NULL
             THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
        CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
        (-1)::pg_catalog.int8 AS d_exposures,
        (CASE WHEN e.converted_at IS NOT NULL THEN -1 ELSE 0 END)::pg_catalog.int8 AS d_orders,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN -(e.attributed_revenue_cents::pg_catalog.numeric) ELSE 0::pg_catalog.numeric END) AS d_revenue,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN -(e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric)
              ELSE 0::pg_catalog.numeric END) AS d_squares
      FROM old_rows e
      UNION ALL
      SELECT
        e.workspace_id,
        pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
        e.experiment_key,
        e.variant_key,
        e.currency_code,
        CASE WHEN e.converted_at IS NOT NULL
             THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
        CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
        1::pg_catalog.int8 AS d_exposures,
        (CASE WHEN e.converted_at IS NOT NULL THEN 1 ELSE 0 END)::pg_catalog.int8 AS d_orders,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN e.attributed_revenue_cents::pg_catalog.numeric ELSE 0::pg_catalog.numeric END) AS d_revenue,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric
              ELSE 0::pg_catalog.numeric END) AS d_squares
      FROM new_rows e
    ) s
    GROUP BY
      s.workspace_id,
      s.rollup_date,
      s.experiment_key,
      s.variant_key,
      s.currency_code,
      s.conversion_currency,
      s.unit_verified
    HAVING pg_catalog.sum(d_exposures) <> 0
        OR pg_catalog.sum(d_orders) <> 0
        OR pg_catalog.sum(d_revenue) <> 0
        OR pg_catalog.sum(d_squares) <> 0
  ), locked AS (
    SELECT
      r.workspace_id,
      r.rollup_date,
      r.experiment_key,
      r.variant_key,
      r.currency_code,
      r.conversion_currency,
      r.unit_verified,
      d.d_exposures,
      d.d_orders,
      d.d_revenue,
      d.d_squares
    FROM convert.experiment_exposures_rollup_daily r
    JOIN deltas d
      ON r.workspace_id = d.workspace_id
     AND r.rollup_date = d.rollup_date
     AND r.experiment_key = d.experiment_key
     AND r.variant_key = d.variant_key
     AND r.currency_code IS NOT DISTINCT FROM d.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM d.conversion_currency
     AND r.unit_verified = d.unit_verified
    ORDER BY
      r.workspace_id,
      r.rollup_date,
      r.experiment_key COLLATE "C",
      r.variant_key COLLATE "C",
      r.currency_code COLLATE "C" NULLS FIRST,
      r.conversion_currency COLLATE "C" NULLS FIRST,
      r.unit_verified
    FOR UPDATE OF r
  )
  UPDATE convert.experiment_exposures_rollup_daily r
     SET exposures = r.exposures + l.d_exposures,
         orders = r.orders + l.d_orders,
         revenue_cents = r.revenue_cents + l.d_revenue,
         sum_sq_revenue_cents = r.sum_sq_revenue_cents + l.d_squares
    FROM locked l
   WHERE r.workspace_id = l.workspace_id
     AND r.rollup_date = l.rollup_date
     AND r.experiment_key = l.experiment_key
     AND r.variant_key = l.variant_key
     AND r.currency_code IS NOT DISTINCT FROM l.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM l.conversion_currency
     AND r.unit_verified = l.unit_verified;

  RETURN NULL;
END
$$;

CREATE FUNCTION convert.sync_tenant_workspace_id() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_generated pg_catalog.uuid;
  v_tenant_changed pg_catalog.bool;
  v_workspace_changed pg_catalog.bool;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NULL THEN
      NEW.workspace_id := NEW.tenant_id;
    ELSIF NEW.workspace_id IS NOT NULL AND NEW.tenant_id IS NULL THEN
      NEW.tenant_id := NEW.workspace_id;
    ELSIF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NOT NULL THEN
      IF NEW.tenant_id <> NEW.workspace_id THEN
        RAISE EXCEPTION 'tenant_id and workspace_id must match'
          USING ERRCODE = '22023';
      END IF;
    ELSIF TG_TABLE_SCHEMA = 'convert' AND TG_TABLE_NAME = 'tenants' THEN
      v_generated := pg_catalog.uuidv7();
      NEW.tenant_id := v_generated;
      NEW.workspace_id := v_generated;
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  v_tenant_changed := NEW.tenant_id IS DISTINCT FROM OLD.tenant_id;
  v_workspace_changed := NEW.workspace_id IS DISTINCT FROM OLD.workspace_id;

  IF v_tenant_changed AND v_workspace_changed THEN
    IF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NOT NULL
       AND NEW.tenant_id <> NEW.workspace_id THEN
      RAISE EXCEPTION 'tenant_id and workspace_id must match'
        USING ERRCODE = '22023';
    END IF;
  ELSIF v_tenant_changed THEN
    NEW.workspace_id := NEW.tenant_id;
  ELSIF v_workspace_changed THEN
    IF OLD.workspace_id IS NULL AND NEW.tenant_id IS NOT NULL
       AND NEW.workspace_id IS NOT NULL AND NEW.tenant_id <> NEW.workspace_id THEN
      RAISE EXCEPTION 'tenant_id and workspace_id must match'
        USING ERRCODE = '22023';
    END IF;
    NEW.tenant_id := NEW.workspace_id;
  ELSE
    IF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NULL THEN
      NEW.workspace_id := NEW.tenant_id;
    ELSIF NEW.workspace_id IS NOT NULL AND NEW.tenant_id IS NULL THEN
      NEW.tenant_id := NEW.workspace_id;
    ELSIF NEW.tenant_id IS NOT NULL AND NEW.workspace_id IS NOT NULL
          AND NEW.tenant_id <> NEW.workspace_id THEN
      RAISE EXCEPTION 'tenant_id and workspace_id must match'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION convert.sync_tenant_workspace_id() IS 'Phase 1 expand-contract trigger keeping legacy tenant_id and canonical workspace_id identical on INSERT/UPDATE and rejecting disagreements with SQLSTATE 22023.';

CREATE FUNCTION public.archway_tenant_id() RETURNS uuid
    LANGUAGE plpgsql STABLE PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog'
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

COMMENT ON FUNCTION public.archway_tenant_id() IS 'Fail-closed PG18 tenant scope helper reading app.workspace_id and legacy app.current_tenant_id; rejects conflicting GUCs with 22023 and malformed UUIDs with 22P02.';

SET default_tablespace = '';

CREATE TABLE convert.blocks (
    block_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    surface text NOT NULL,
    slot text NOT NULL,
    block_type text NOT NULL,
    ruleset_key text,
    display_order integer DEFAULT 0 NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    config_json jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT blocks_workspace_id_not_null1 NOT NULL,
    CONSTRAINT blocks_block_type_check CHECK ((block_type = ANY (ARRAY['upsell_offer'::text, 'callout_banner'::text, 'survey_card'::text, 'control_holdout'::text, 'smart_cart_progress_bar'::text, 'smart_cart_cross_sell'::text, 'smart_cart_addon'::text, 'post_purchase_funnel'::text]))),
    CONSTRAINT blocks_check CHECK ((((surface = ANY (ARRAY['checkout'::text, 'thank_you'::text, 'order_status'::text])) AND (block_type = ANY (ARRAY['upsell_offer'::text, 'callout_banner'::text, 'survey_card'::text, 'control_holdout'::text]))) OR ((surface = 'cart'::text) AND (block_type = ANY (ARRAY['smart_cart_progress_bar'::text, 'smart_cart_cross_sell'::text, 'smart_cart_addon'::text]))) OR ((surface = 'post_purchase'::text) AND (block_type = 'post_purchase_funnel'::text)))),
    CONSTRAINT blocks_surface_check CHECK ((surface = ANY (ARRAY['checkout'::text, 'thank_you'::text, 'order_status'::text, 'cart'::text, 'post_purchase'::text]))),
    CONSTRAINT blocks_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.blocks FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.blocks IS 'Tenant-scoped CRO UI block placements across cart, checkout, thank-you, and order-status slots.';

COMMENT ON COLUMN convert.blocks.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.config_apply_receipts (
    tenant_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    request_hash text NOT NULL,
    plan_hash text NOT NULL,
    before_revision text NOT NULL,
    after_revision text NOT NULL,
    actor text NOT NULL,
    receipt_json jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT config_apply_receipts_workspace_id_not_null1 NOT NULL,
    CONSTRAINT config_apply_receipts_after_revision_check CHECK ((after_revision ~ '^cfg_[0-9a-f]{16}$'::text)),
    CONSTRAINT config_apply_receipts_before_revision_check CHECK ((before_revision ~ '^cfg_[0-9a-f]{16}$'::text)),
    CONSTRAINT config_apply_receipts_idempotency_key_check CHECK (((length(idempotency_key) >= 1) AND (length(idempotency_key) <= 128))),
    CONSTRAINT config_apply_receipts_plan_hash_check CHECK ((plan_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT config_apply_receipts_receipt_json_check CHECK ((jsonb_typeof(receipt_json) = 'object'::text)),
    CONSTRAINT config_apply_receipts_request_hash_check CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT config_apply_receipts_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.config_apply_receipts FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.config_apply_receipts IS 'Idempotency and audit receipts for Estate Config-as-Code v1 apply operations.';

COMMENT ON COLUMN convert.config_apply_receipts.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.config_audit_log (
    audit_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    from_version integer NOT NULL,
    to_version integer NOT NULL,
    profile_digest text NOT NULL,
    actor text NOT NULL,
    summary_json jsonb NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT config_audit_log_workspace_id_not_null1 NOT NULL,
    CONSTRAINT config_audit_log_from_version_check CHECK ((from_version >= 0)),
    CONSTRAINT config_audit_log_to_version_check CHECK ((to_version >= 0)),
    CONSTRAINT config_audit_log_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.config_audit_log FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.config_audit_log IS 'Append-only tenant configuration version audit trail protected against update and delete.';

COMMENT ON COLUMN convert.config_audit_log.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.copurchase_edges (
    tenant_id uuid NOT NULL,
    source_product_id text NOT NULL,
    target_product_id text NOT NULL,
    target_variant_id text NOT NULL,
    cooccurrence_count integer DEFAULT 0 NOT NULL,
    support double precision DEFAULT 0 NOT NULL,
    confidence double precision DEFAULT 0 NOT NULL,
    lift double precision DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT copurchase_edges_workspace_id_not_null1 NOT NULL,
    CONSTRAINT copurchase_edges_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT copurchase_edges_cooccurrence_count_check CHECK ((cooccurrence_count >= 0)),
    CONSTRAINT copurchase_edges_lift_check CHECK ((lift >= (0)::double precision)),
    CONSTRAINT copurchase_edges_support_check CHECK (((support >= (0)::double precision) AND (support <= (1)::double precision))),
    CONSTRAINT copurchase_edges_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.copurchase_edges FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.copurchase_edges IS 'Computed product-to-variant co-purchase graph edges with support, confidence, and lift scores.';

COMMENT ON COLUMN convert.copurchase_edges.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.copurchase_product_counts (
    tenant_id uuid NOT NULL,
    product_id text NOT NULL,
    order_count bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT copurchase_product_counts_workspace_id_not_null1 NOT NULL,
    CONSTRAINT copurchase_product_counts_order_count_check CHECK ((order_count >= 0)),
    CONSTRAINT copurchase_product_counts_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.copurchase_product_counts FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.copurchase_product_counts IS 'Per-product order frequency counters backing co-purchase lift calculations.';

COMMENT ON COLUMN convert.copurchase_product_counts.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.copurchase_variant_counts (
    tenant_id uuid NOT NULL,
    variant_id text NOT NULL,
    order_count bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT copurchase_variant_counts_workspace_id_not_null1 NOT NULL,
    CONSTRAINT copurchase_variant_counts_order_count_check CHECK ((order_count >= 0)),
    CONSTRAINT copurchase_variant_counts_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.copurchase_variant_counts FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.copurchase_variant_counts IS 'Per-variant order frequency counters backing co-purchase lift calculations.';

COMMENT ON COLUMN convert.copurchase_variant_counts.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.events_rollup_daily (
    tenant_id uuid NOT NULL,
    rollup_date date NOT NULL,
    surface text NOT NULL,
    slot text NOT NULL,
    block_key text DEFAULT ''::text NOT NULL,
    experiment_key text DEFAULT ''::text NOT NULL,
    variant_key text DEFAULT ''::text NOT NULL,
    currency_code text DEFAULT 'USD'::text NOT NULL,
    impressions bigint DEFAULT 0 NOT NULL,
    interactions bigint DEFAULT 0 NOT NULL,
    accepts bigint DEFAULT 0 NOT NULL,
    orders_count bigint DEFAULT 0 NOT NULL,
    attributed_revenue_cents bigint DEFAULT 0 NOT NULL,
    incremental_revenue_cents bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    sum_sq_revenue_cents numeric(38,0) DEFAULT 0 NOT NULL,
    workspace_id uuid CONSTRAINT events_rollup_daily_workspace_id_not_null1 NOT NULL,
    CONSTRAINT events_rollup_daily_accepts_check CHECK ((accepts >= 0)),
    CONSTRAINT events_rollup_daily_attributed_revenue_cents_check CHECK ((attributed_revenue_cents >= 0)),
    CONSTRAINT events_rollup_daily_impressions_check CHECK ((impressions >= 0)),
    CONSTRAINT events_rollup_daily_interactions_check CHECK ((interactions >= 0)),
    CONSTRAINT events_rollup_daily_orders_count_check CHECK ((orders_count >= 0)),
    CONSTRAINT events_rollup_daily_sum_sq_revenue_cents_check CHECK ((sum_sq_revenue_cents >= (0)::numeric)),
    CONSTRAINT events_rollup_daily_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.events_rollup_daily FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.events_rollup_daily IS 'Daily aggregated surface, slot, block, and experiment conversion and revenue rollups.';

COMMENT ON COLUMN convert.events_rollup_daily.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.experiment_exposures (
    exposure_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    experiment_id uuid,
    experiment_key text NOT NULL,
    variant_key text NOT NULL,
    is_holdout boolean DEFAULT false NOT NULL,
    subject_token_hash text NOT NULL,
    cart_token_hash text,
    order_id text,
    slot text NOT NULL,
    currency_code text,
    subtotal_cents bigint,
    converted_at timestamp with time zone,
    attributed_revenue_cents bigint,
    exposed_at timestamp with time zone DEFAULT now() NOT NULL,
    surface text,
    attributed_currency_code text,
    monetary_unit_verified boolean DEFAULT true NOT NULL,
    workspace_id uuid CONSTRAINT experiment_exposures_workspace_id_not_null1 NOT NULL,
    CONSTRAINT experiment_exposures_attributed_revenue_cents_check CHECK (((attributed_revenue_cents IS NULL) OR (attributed_revenue_cents >= 0))),
    CONSTRAINT experiment_exposures_subtotal_cents_check CHECK (((subtotal_cents IS NULL) OR (subtotal_cents >= 0))),
    CONSTRAINT experiment_exposures_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.experiment_exposures FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.experiment_exposures IS 'Per-subject experiment variant assignments, cart tokens, and order attribution records.';

COMMENT ON COLUMN convert.experiment_exposures.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.experiment_exposures_rollup_daily (
    tenant_id uuid NOT NULL,
    rollup_date date NOT NULL,
    experiment_key text NOT NULL,
    variant_key text NOT NULL,
    currency_code text,
    conversion_currency text,
    unit_verified boolean NOT NULL,
    exposures bigint NOT NULL,
    orders bigint NOT NULL,
    revenue_cents numeric DEFAULT 0 NOT NULL,
    sum_sq_revenue_cents numeric DEFAULT 0 NOT NULL,
    workspace_id uuid CONSTRAINT experiment_exposures_rollup_daily_workspace_id_not_null1 NOT NULL,
    CONSTRAINT experiment_exposures_rollup_daily_exposures_check CHECK ((exposures >= 0)),
    CONSTRAINT experiment_exposures_rollup_daily_orders_check CHECK ((orders >= 0)),
    CONSTRAINT experiment_exposures_rollup_daily_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.experiment_exposures_rollup_daily FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.experiment_exposures_rollup_daily IS 'Trigger-maintained daily experiment exposure and attributed revenue rollups.';

COMMENT ON COLUMN convert.experiment_exposures_rollup_daily.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.experiments (
    experiment_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    surface text NOT NULL,
    slot text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    variants_json jsonb NOT NULL,
    winner_variant_key text,
    started_at timestamp with time zone,
    ended_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    guardrails_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    workspace_id uuid CONSTRAINT experiments_workspace_id_not_null1 NOT NULL,
    CONSTRAINT experiments_guardrails_json_check CHECK ((jsonb_typeof(guardrails_json) = 'object'::text)),
    CONSTRAINT experiments_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'running'::text, 'paused'::text, 'concluded'::text, 'archived'::text]))),
    CONSTRAINT experiments_surface_check CHECK ((surface = ANY (ARRAY['checkout'::text, 'thank_you'::text, 'order_status'::text, 'cart'::text, 'post_purchase'::text, 'landing_page'::text]))),
    CONSTRAINT experiments_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.experiments FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.experiments IS 'Tenant-scoped A/B and holdout experiment definitions and variant weight splits.';

COMMENT ON COLUMN convert.experiments.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.gdpr_redaction_audit (
    redaction_id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    deleted_receipt_count integer NOT NULL,
    redacted_at timestamp with time zone DEFAULT now() NOT NULL,
    redaction_kind text DEFAULT 'shop'::text NOT NULL,
    workspace_id uuid CONSTRAINT gdpr_redaction_audit_workspace_id_not_null1 NOT NULL,
    CONSTRAINT gdpr_redaction_audit_deleted_receipt_count_check CHECK ((deleted_receipt_count >= 0)),
    CONSTRAINT gdpr_redaction_audit_redaction_kind_check CHECK ((redaction_kind = ANY (ARRAY['shop'::text, 'customer'::text]))),
    CONSTRAINT gdpr_redaction_audit_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.gdpr_redaction_audit FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.gdpr_redaction_audit IS 'Append-only audit log recording completed shop and per-order customer GDPR redactions.';

COMMENT ON COLUMN convert.gdpr_redaction_audit.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.host_connections (
    connection_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    host text NOT NULL,
    deployment text NOT NULL,
    shop_domain text,
    api_version text NOT NULL,
    scopes text[] DEFAULT '{}'::text[] NOT NULL,
    secret_slot_ref text,
    webhook_secret_slot_ref text,
    checkout_block_provider_id text,
    status text DEFAULT 'active'::text NOT NULL,
    installed_at timestamp with time zone,
    uninstalled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT host_connections_workspace_id_not_null1 NOT NULL,
    CONSTRAINT host_connections_host_check CHECK ((host = ANY (ARRAY['shopify'::text, 'commerce'::text]))),
    CONSTRAINT host_connections_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'disconnected'::text]))),
    CONSTRAINT host_connections_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.host_connections FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.host_connections IS 'Active and disconnected Shopify and Archway Commerce host connection metadata per tenant.';

COMMENT ON COLUMN convert.host_connections.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.hosted_survey_submissions (
    tenant_id uuid NOT NULL,
    token_jti text NOT NULL,
    survey_key text NOT NULL,
    order_id text,
    status text NOT NULL,
    answer_json jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT hosted_survey_submissions_workspace_id_not_null1 NOT NULL,
    CONSTRAINT hosted_survey_submissions_answer_matches_status CHECK ((((status = 'claimed'::text) AND (answer_json IS NULL)) OR ((status = 'stored'::text) AND (answer_json IS NOT NULL) AND (jsonb_typeof(answer_json) = 'object'::text)))),
    CONSTRAINT hosted_survey_submissions_jti_bounded CHECK (((char_length(token_jti) >= 1) AND (char_length(token_jti) <= 128))),
    CONSTRAINT hosted_survey_submissions_order_id_bounded CHECK (((order_id IS NULL) OR ((char_length(order_id) >= 1) AND (char_length(order_id) <= 256)))),
    CONSTRAINT hosted_survey_submissions_status_check CHECK ((status = ANY (ARRAY['claimed'::text, 'stored'::text]))),
    CONSTRAINT hosted_survey_submissions_survey_key_bounded CHECK (((char_length(survey_key) >= 1) AND (char_length(survey_key) <= 128))),
    CONSTRAINT hosted_survey_submissions_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.hosted_survey_submissions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.hosted_survey_submissions IS 'Deduplicated hosted post-purchase and standalone survey submission records.';

COMMENT ON COLUMN convert.hosted_survey_submissions.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.installed_app_extensions (
    tenant_id uuid NOT NULL,
    app_slug text NOT NULL,
    version text NOT NULL,
    pinned_sha text,
    manifest_sha256 text NOT NULL,
    plan_hash text NOT NULL,
    owned_resources_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    installed_by text NOT NULL,
    installed_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT installed_app_extensions_workspace_id_not_null1 NOT NULL,
    CONSTRAINT installed_app_extensions_app_slug_check CHECK ((app_slug ~ '^[a-z][a-z0-9_-]{1,63}$'::text)),
    CONSTRAINT installed_app_extensions_installed_by_check CHECK (((char_length(installed_by) >= 1) AND (char_length(installed_by) <= 128))),
    CONSTRAINT installed_app_extensions_manifest_sha256_check CHECK ((manifest_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT installed_app_extensions_owned_resources_json_check CHECK ((jsonb_typeof(owned_resources_json) = 'object'::text)),
    CONSTRAINT installed_app_extensions_pinned_sha_check CHECK (((pinned_sha IS NULL) OR (pinned_sha ~ '^[0-9a-f]{40}$'::text))),
    CONSTRAINT installed_app_extensions_plan_hash_check CHECK ((plan_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT installed_app_extensions_version_check CHECK (((char_length(version) >= 1) AND (char_length(version) <= 128))),
    CONSTRAINT installed_app_extensions_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.installed_app_extensions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.installed_app_extensions IS 'Installed storefront, checkout, and post-purchase app extension registrations per tenant.';

COMMENT ON COLUMN convert.installed_app_extensions.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.landing_pages (
    landing_page_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    slug text NOT NULL,
    title text NOT NULL,
    cms_document_ref text NOT NULL,
    mdx_blocks_ref text,
    ruleset_key text,
    experiment_key text,
    offer_bindings_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    targeting_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    bindings_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    workspace_id uuid CONSTRAINT landing_pages_workspace_id_not_null1 NOT NULL,
    CONSTRAINT landing_pages_bindings_json_check CHECK ((jsonb_typeof(bindings_json) = 'object'::text)),
    CONSTRAINT landing_pages_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.landing_pages FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.landing_pages IS 'Published CRO landing page bindings connecting CMS documents, rulesets, and experiments.';

COMMENT ON COLUMN convert.landing_pages.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.order_receipts (
    tenant_id uuid NOT NULL,
    order_id text NOT NULL,
    lines_json jsonb NOT NULL,
    subtotal_cents bigint NOT NULL,
    currency_code text NOT NULL,
    ordered_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    checkout_token text,
    order_token text,
    workspace_id uuid CONSTRAINT order_receipts_workspace_id_not_null1 NOT NULL,
    CONSTRAINT order_receipts_lines_json_check CHECK ((jsonb_typeof(lines_json) = 'array'::text)),
    CONSTRAINT order_receipts_subtotal_cents_check CHECK ((subtotal_cents >= 0)),
    CONSTRAINT order_receipts_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.order_receipts FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.order_receipts IS 'Append-only ingested order line receipts keyed by (tenant_id, order_id) for attribution and co-purchase.';

COMMENT ON COLUMN convert.order_receipts.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.post_purchase_changeset_ledger (
    tenant_id uuid NOT NULL,
    reference_id text NOT NULL,
    funnel_key text NOT NULL,
    step_key text NOT NULL,
    signed_at timestamp with time zone DEFAULT now() NOT NULL,
    order_id text,
    workspace_id uuid CONSTRAINT post_purchase_changeset_ledger_workspace_id_not_null1 NOT NULL,
    CONSTRAINT post_purchase_changeset_ledger_order_id_not_blank CHECK (((order_id IS NULL) OR (btrim(order_id, ' 	
'::text) <> ''::text))),
    CONSTRAINT post_purchase_changeset_ledger_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.post_purchase_changeset_ledger FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.post_purchase_changeset_ledger IS 'Append-only ledger of accepted Shopify post-purchase upsell changeset mutations.';

COMMENT ON COLUMN convert.post_purchase_changeset_ledger.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.post_purchase_funnel_state (
    tenant_id uuid NOT NULL,
    reference_id text NOT NULL,
    funnel_key text NOT NULL,
    current_step_key text NOT NULL,
    step_started_at timestamp with time zone NOT NULL,
    step_history jsonb DEFAULT '[]'::jsonb NOT NULL,
    accepted_variant_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    signed_steps integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    order_id text,
    workspace_id uuid CONSTRAINT post_purchase_funnel_state_workspace_id_not_null1 NOT NULL,
    CONSTRAINT post_purchase_funnel_state_accepted_array CHECK ((jsonb_typeof(accepted_variant_ids) = 'array'::text)),
    CONSTRAINT post_purchase_funnel_state_history_array CHECK ((jsonb_typeof(step_history) = 'array'::text)),
    CONSTRAINT post_purchase_funnel_state_order_id_not_blank CHECK (((order_id IS NULL) OR (btrim(order_id, ' 	
'::text) <> ''::text))),
    CONSTRAINT post_purchase_funnel_state_signed_steps CHECK ((signed_steps >= 0)),
    CONSTRAINT post_purchase_funnel_state_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.post_purchase_funnel_state FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.post_purchase_funnel_state IS 'Per-checkout stateful post-purchase upsell funnel step progression and offer history.';

COMMENT ON COLUMN convert.post_purchase_funnel_state.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.promo_placements (
    promo_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    kind text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    config_json jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT promo_placements_workspace_id_not_null1 NOT NULL,
    CONSTRAINT promo_placements_config_json_check CHECK ((jsonb_typeof(config_json) = 'object'::text)),
    CONSTRAINT promo_placements_kind_check CHECK ((kind = ANY (ARRAY['promo_bar'::text, 'promo_overlay'::text]))),
    CONSTRAINT promo_placements_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.promo_placements FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.promo_placements IS 'Storefront promotional bar, overlay, and merchandising placement configurations.';

COMMENT ON COLUMN convert.promo_placements.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.quizzes (
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    definition_json jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT quizzes_workspace_id_not_null1 NOT NULL,
    CONSTRAINT quizzes_definition_object CHECK ((jsonb_typeof(definition_json) = 'object'::text)),
    CONSTRAINT quizzes_key_bounded CHECK (((char_length(key) >= 1) AND (char_length(key) <= 128))),
    CONSTRAINT quizzes_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.quizzes FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.quizzes IS 'Merchant-authored interactive product recommendation quiz definitions and branching rules.';

COMMENT ON COLUMN convert.quizzes.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.redacted_orders (
    tenant_id uuid NOT NULL,
    order_id_hash text NOT NULL,
    redacted_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT redacted_orders_workspace_id_not_null1 NOT NULL,
    CONSTRAINT redacted_orders_order_id_hash_check CHECK ((order_id_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT redacted_orders_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.redacted_orders FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.redacted_orders IS 'Order ID exclusion tombstones preventing redacted orders from re-entering attribution or rollups.';

COMMENT ON COLUMN convert.redacted_orders.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.rulesets (
    ruleset_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    definition_json jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT rulesets_workspace_id_not_null1 NOT NULL,
    CONSTRAINT rulesets_version_check CHECK ((version >= 1)),
    CONSTRAINT rulesets_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.rulesets FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.rulesets IS 'Versioned merchandising and targeting ruleset definitions evaluated by the Rust kernel.';

COMMENT ON COLUMN convert.rulesets.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.survey_impressions (
    impression_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    survey_id uuid,
    survey_key text NOT NULL,
    order_id text NOT NULL,
    surface text DEFAULT 'thank_you'::text NOT NULL,
    slot text DEFAULT 'thank_you_after_details'::text NOT NULL,
    impressed_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_id uuid CONSTRAINT survey_impressions_workspace_id_not_null1 NOT NULL,
    CONSTRAINT survey_impressions_surface_check CHECK ((surface = ANY (ARRAY['thank_you'::text, 'order_status'::text]))),
    CONSTRAINT survey_impressions_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.survey_impressions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.survey_impressions IS 'Per-order post-purchase survey impression records for response-rate analytics.';

COMMENT ON COLUMN convert.survey_impressions.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.survey_questions (
    survey_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    slot text DEFAULT 'thank_you_after_details'::text NOT NULL,
    prompt text NOT NULL,
    options_json jsonb NOT NULL,
    randomize_options boolean DEFAULT true NOT NULL,
    allow_other boolean DEFAULT true NOT NULL,
    other_label text,
    skip_returning_customers boolean DEFAULT true NOT NULL,
    metafield_namespace text DEFAULT 'archway_convert'::text NOT NULL,
    metafield_key text DEFAULT 'attribution_source'::text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    follow_up_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    exclude_order_tags text[] DEFAULT '{}'::text[] NOT NULL,
    question_type text DEFAULT 'single_choice'::text NOT NULL,
    target_product_ids text[] DEFAULT '{}'::text[] NOT NULL,
    target_countries text[] DEFAULT '{}'::text[] NOT NULL,
    max_selections integer,
    incentive_json jsonb,
    workspace_id uuid CONSTRAINT survey_questions_workspace_id_not_null1 NOT NULL,
    CONSTRAINT survey_questions_incentive_json_check CHECK (((incentive_json IS NULL) OR (jsonb_typeof(incentive_json) = 'object'::text))),
    CONSTRAINT survey_questions_max_selections_check CHECK (((max_selections IS NULL) OR ((max_selections >= 1) AND (max_selections <= 20)))),
    CONSTRAINT survey_questions_question_type_check CHECK ((question_type = ANY (ARRAY['single_choice'::text, 'multi_response'::text, 'nps'::text, 'open_ended'::text, 'date'::text]))),
    CONSTRAINT survey_questions_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.survey_questions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.survey_questions IS 'Tenant-scoped post-purchase and hosted survey question definitions and answer options.';

COMMENT ON COLUMN convert.survey_questions.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.survey_responses (
    response_id uuid DEFAULT uuidv7() NOT NULL,
    tenant_id uuid NOT NULL,
    survey_id uuid,
    survey_key text NOT NULL,
    order_id text NOT NULL,
    selected_option_key text NOT NULL,
    other_text text,
    metafield_written_at timestamp with time zone,
    submitted_at timestamp with time zone DEFAULT now() NOT NULL,
    metafield_status text DEFAULT 'pending'::text NOT NULL,
    approval_request_id text,
    follow_up_option_key text,
    follow_up_text text,
    follow_up_submitted_at timestamp with time zone,
    follow_up_metafield_status text,
    follow_up_approval_request_id text,
    selected_option_keys text[] DEFAULT '{}'::text[] NOT NULL,
    nps_score smallint,
    date_answer date,
    response_position integer,
    submit_delta_ms integer,
    attributed_revenue_cents bigint,
    currency_code text,
    utm_source text,
    utm_campaign text,
    coupon_code text,
    metafield_claimed_at timestamp with time zone,
    metafield_attempts integer DEFAULT 0 NOT NULL,
    follow_up_metafield_claimed_at timestamp with time zone,
    follow_up_metafield_attempts integer DEFAULT 0 NOT NULL,
    follow_up_metafield_written_at timestamp with time zone,
    workspace_id uuid CONSTRAINT survey_responses_workspace_id_not_null1 NOT NULL,
    CONSTRAINT chk_survey_responses_claimed_only_when_pending CHECK (((metafield_claimed_at IS NULL) OR (metafield_status = 'pending'::text))),
    CONSTRAINT survey_responses_attributed_revenue_cents_check CHECK ((attributed_revenue_cents >= 0)),
    CONSTRAINT survey_responses_currency_code_check CHECK (((currency_code IS NULL) OR (currency_code ~ '^[A-Z]{3}$'::text))),
    CONSTRAINT survey_responses_follow_up_metafield_attempts_check CHECK ((follow_up_metafield_attempts >= 0)),
    CONSTRAINT survey_responses_follow_up_metafield_status_check CHECK (((follow_up_metafield_status IS NULL) OR (follow_up_metafield_status = ANY (ARRAY['pending'::text, 'pending_approval'::text, 'written'::text, 'failed'::text, 'skipped'::text])))),
    CONSTRAINT survey_responses_metafield_attempts_check CHECK ((metafield_attempts >= 0)),
    CONSTRAINT survey_responses_metafield_status_check CHECK ((metafield_status = ANY (ARRAY['pending'::text, 'pending_approval'::text, 'written'::text, 'failed'::text]))),
    CONSTRAINT survey_responses_nps_score_check CHECK (((nps_score >= 0) AND (nps_score <= 10))),
    CONSTRAINT survey_responses_response_position_check CHECK ((response_position >= 0)),
    CONSTRAINT survey_responses_submit_delta_ms_check CHECK ((submit_delta_ms >= 0)),
    CONSTRAINT survey_responses_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.survey_responses FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.survey_responses IS 'Customer survey answer records and Shopify metafield sync status tracking.';

COMMENT ON COLUMN convert.survey_responses.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.tenant_order_counters (
    tenant_id uuid NOT NULL,
    order_count bigint DEFAULT 0 NOT NULL,
    next_copurchase_refresh_at_order bigint DEFAULT 100 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    copurchase_rebuild_required boolean DEFAULT false NOT NULL,
    workspace_id uuid CONSTRAINT tenant_order_counters_workspace_id_not_null1 NOT NULL,
    CONSTRAINT tenant_order_counters_next_copurchase_refresh_at_order_check CHECK ((next_copurchase_refresh_at_order >= 1)),
    CONSTRAINT tenant_order_counters_order_count_check CHECK ((order_count >= 0)),
    CONSTRAINT tenant_order_counters_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.tenant_order_counters FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.tenant_order_counters IS 'O(1) per-tenant order counts and scheduled co-purchase full-refresh thresholds.';

COMMENT ON COLUMN convert.tenant_order_counters.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE convert.tenants (
    tenant_id uuid NOT NULL,
    tenant_key text NOT NULL,
    host text NOT NULL,
    deployment text NOT NULL,
    shop_id text,
    client_id text,
    display_name text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    config_version integer DEFAULT 0 NOT NULL,
    config_digest text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    snapshot_revision bigint DEFAULT 0 NOT NULL,
    workspace_id uuid CONSTRAINT tenants_workspace_id_not_null1 NOT NULL,
    CONSTRAINT tenants_config_version_check CHECK ((config_version >= 0)),
    CONSTRAINT tenants_host_check CHECK ((host = ANY (ARRAY['shopify'::text, 'commerce'::text]))),
    CONSTRAINT tenants_status_check CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'uninstalled'::text]))),
    CONSTRAINT tenants_workspace_id_eq_tenant_id CHECK ((workspace_id = tenant_id))
);

ALTER TABLE ONLY convert.tenants FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE convert.tenants IS 'Root tenant registry holding internal UUIDv7 tenant_id, host binding, status, and snapshot revision.';

COMMENT ON COLUMN convert.tenants.workspace_id IS 'Phase 1 expand-contract bridge: canonical workspace UUID synced bidirectionally with legacy tenant_id by convert.sync_tenant_workspace_id() and enforced equal by CHECK constraint; preserves exact existing UUIDs ahead of Phase 2 cutover and Phase 3 contraction.';

CREATE TABLE public.workflow_runs (
    run_id uuid NOT NULL,
    workspace_id text NOT NULL,
    workflow_name text NOT NULL,
    idempotency_key text NOT NULL,
    status text NOT NULL,
    input_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    output_json jsonb,
    error_message text,
    wake_at timestamp with time zone,
    waiting_signal text,
    signal_seq bigint DEFAULT 0 NOT NULL,
    lease_owner text,
    claim_token text,
    lease_expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workflow_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'sleeping'::text, 'waiting_signal'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'unknown_interrupted'::text])))
);

ALTER TABLE ONLY public.workflow_runs FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.workflow_runs IS 'Durable workflow execution records isolated by workspace_id for convert_app and open to convert_workflow_worker.';

CREATE TABLE public.workflow_signals (
    signal_id bigint NOT NULL,
    run_id uuid NOT NULL,
    signal_name text NOT NULL,
    payload_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.workflow_signals FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.workflow_signals IS 'Inbound workflow signals scoped via parent workflow_runs row under FORCE RLS.';

CREATE SEQUENCE public.workflow_signals_signal_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.workflow_signals_signal_id_seq OWNED BY public.workflow_signals.signal_id;

CREATE TABLE public.workflow_steps (
    run_id uuid NOT NULL,
    step_id text NOT NULL,
    side_effect boolean DEFAULT false NOT NULL,
    status text NOT NULL,
    attempts integer DEFAULT 1 NOT NULL,
    output_json jsonb,
    error_message text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT workflow_steps_status_check CHECK ((status = ANY (ARRAY['started'::text, 'completed'::text, 'failed'::text, 'unknown'::text])))
);

ALTER TABLE ONLY public.workflow_steps FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.workflow_steps IS 'Durable workflow step checkpoints scoped via parent workflow_runs row under FORCE RLS.';

ALTER TABLE ONLY public.workflow_signals ALTER COLUMN signal_id SET DEFAULT nextval('public.workflow_signals_signal_id_seq'::regclass);

ALTER TABLE ONLY convert.blocks
    ADD CONSTRAINT blocks_pkey PRIMARY KEY (block_id);

ALTER TABLE ONLY convert.blocks
    ADD CONSTRAINT blocks_tenant_id_key_key UNIQUE (tenant_id, key);

ALTER TABLE ONLY convert.config_apply_receipts
    ADD CONSTRAINT config_apply_receipts_pkey PRIMARY KEY (tenant_id, idempotency_key);

ALTER TABLE ONLY convert.config_audit_log
    ADD CONSTRAINT config_audit_log_pkey PRIMARY KEY (audit_id);

ALTER TABLE ONLY convert.copurchase_edges
    ADD CONSTRAINT copurchase_edges_pkey PRIMARY KEY (tenant_id, source_product_id, target_variant_id);

ALTER TABLE ONLY convert.copurchase_product_counts
    ADD CONSTRAINT copurchase_product_counts_pkey PRIMARY KEY (tenant_id, product_id);

ALTER TABLE ONLY convert.copurchase_variant_counts
    ADD CONSTRAINT copurchase_variant_counts_pkey PRIMARY KEY (tenant_id, variant_id);

ALTER TABLE ONLY convert.events_rollup_daily
    ADD CONSTRAINT events_rollup_daily_pkey PRIMARY KEY (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code);

ALTER TABLE ONLY convert.experiment_exposures
    ADD CONSTRAINT experiment_exposures_pkey PRIMARY KEY (exposure_id);

ALTER TABLE ONLY convert.experiment_exposures
    ADD CONSTRAINT experiment_exposures_tenant_id_experiment_key_subject_token_key UNIQUE (tenant_id, experiment_key, subject_token_hash);

ALTER TABLE ONLY convert.experiments
    ADD CONSTRAINT experiments_pkey PRIMARY KEY (experiment_id);

ALTER TABLE ONLY convert.experiments
    ADD CONSTRAINT experiments_tenant_id_experiment_id_key UNIQUE (tenant_id, experiment_id);

ALTER TABLE ONLY convert.experiments
    ADD CONSTRAINT experiments_tenant_id_key_key UNIQUE (tenant_id, key);

ALTER TABLE ONLY convert.gdpr_redaction_audit
    ADD CONSTRAINT gdpr_redaction_audit_pkey PRIMARY KEY (redaction_id);

ALTER TABLE ONLY convert.host_connections
    ADD CONSTRAINT host_connections_pkey PRIMARY KEY (connection_id);

ALTER TABLE ONLY convert.host_connections
    ADD CONSTRAINT host_connections_tenant_id_host_deployment_key UNIQUE (tenant_id, host, deployment);

ALTER TABLE ONLY convert.hosted_survey_submissions
    ADD CONSTRAINT hosted_survey_submissions_pkey PRIMARY KEY (tenant_id, token_jti);

ALTER TABLE ONLY convert.installed_app_extensions
    ADD CONSTRAINT installed_app_extensions_pkey PRIMARY KEY (tenant_id, app_slug);

ALTER TABLE ONLY convert.landing_pages
    ADD CONSTRAINT landing_pages_pkey PRIMARY KEY (landing_page_id);

ALTER TABLE ONLY convert.landing_pages
    ADD CONSTRAINT landing_pages_tenant_id_key_key UNIQUE (tenant_id, key);

ALTER TABLE ONLY convert.landing_pages
    ADD CONSTRAINT landing_pages_tenant_id_slug_key UNIQUE (tenant_id, slug) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY convert.order_receipts
    ADD CONSTRAINT order_receipts_pkey PRIMARY KEY (tenant_id, order_id);

ALTER TABLE ONLY convert.post_purchase_changeset_ledger
    ADD CONSTRAINT post_purchase_changeset_ledger_pkey PRIMARY KEY (tenant_id, reference_id, funnel_key, step_key);

ALTER TABLE ONLY convert.post_purchase_funnel_state
    ADD CONSTRAINT post_purchase_funnel_state_pkey PRIMARY KEY (tenant_id, reference_id);

ALTER TABLE ONLY convert.promo_placements
    ADD CONSTRAINT promo_placements_pkey PRIMARY KEY (promo_id);

ALTER TABLE ONLY convert.promo_placements
    ADD CONSTRAINT promo_placements_tenant_id_key_key UNIQUE (tenant_id, key);

ALTER TABLE ONLY convert.quizzes
    ADD CONSTRAINT quizzes_pkey PRIMARY KEY (tenant_id, key);

ALTER TABLE ONLY convert.redacted_orders
    ADD CONSTRAINT redacted_orders_pkey PRIMARY KEY (tenant_id, order_id_hash);

ALTER TABLE ONLY convert.rulesets
    ADD CONSTRAINT rulesets_pkey PRIMARY KEY (ruleset_id);

ALTER TABLE ONLY convert.rulesets
    ADD CONSTRAINT rulesets_tenant_id_key_key UNIQUE (tenant_id, key);

ALTER TABLE ONLY convert.survey_impressions
    ADD CONSTRAINT survey_impressions_pkey PRIMARY KEY (impression_id);

ALTER TABLE ONLY convert.survey_impressions
    ADD CONSTRAINT survey_impressions_tenant_id_survey_key_order_id_key UNIQUE (tenant_id, survey_key, order_id);

ALTER TABLE ONLY convert.survey_questions
    ADD CONSTRAINT survey_questions_pkey PRIMARY KEY (survey_id);

ALTER TABLE ONLY convert.survey_questions
    ADD CONSTRAINT survey_questions_tenant_id_key_key UNIQUE (tenant_id, key);

ALTER TABLE ONLY convert.survey_questions
    ADD CONSTRAINT survey_questions_tenant_id_survey_id_key UNIQUE (tenant_id, survey_id);

ALTER TABLE ONLY convert.survey_responses
    ADD CONSTRAINT survey_responses_pkey PRIMARY KEY (response_id);

ALTER TABLE ONLY convert.survey_responses
    ADD CONSTRAINT survey_responses_tenant_id_survey_key_order_id_key UNIQUE (tenant_id, survey_key, order_id);

ALTER TABLE ONLY convert.tenant_order_counters
    ADD CONSTRAINT tenant_order_counters_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY convert.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY convert.tenants
    ADD CONSTRAINT tenants_tenant_key_key UNIQUE (tenant_key);

ALTER TABLE ONLY convert.tenants
    ADD CONSTRAINT tenants_workspace_id_key UNIQUE (workspace_id);

ALTER TABLE ONLY convert.experiment_exposures_rollup_daily
    ADD CONSTRAINT uq_convert_exp_exposures_rollup_daily_workspace UNIQUE NULLS NOT DISTINCT (workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified);

ALTER TABLE ONLY convert.experiment_exposures_rollup_daily
    ADD CONSTRAINT uq_convert_experiment_exposures_rollup_daily UNIQUE NULLS NOT DISTINCT (tenant_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified);

ALTER TABLE ONLY convert.landing_pages
    ADD CONSTRAINT uq_convert_landing_pages_workspace_slug UNIQUE (workspace_id, slug) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_pkey PRIMARY KEY (run_id);

ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_workspace_id_idempotency_key_key UNIQUE (workspace_id, idempotency_key);

ALTER TABLE ONLY public.workflow_signals
    ADD CONSTRAINT workflow_signals_pkey PRIMARY KEY (signal_id);

ALTER TABLE ONLY public.workflow_steps
    ADD CONSTRAINT workflow_steps_pkey PRIMARY KEY (run_id, step_id);

CREATE INDEX idx_blocks_enabled_tenant_surface_slot ON convert.blocks USING btree (tenant_id, surface, slot, display_order, key) WHERE enabled;

CREATE INDEX idx_blocks_enabled_workspace_surface_slot ON convert.blocks USING btree (workspace_id, surface, slot, display_order, key) WHERE enabled;

CREATE INDEX idx_convert_blocks_tenant_surface_slot ON convert.blocks USING btree (tenant_id, surface, slot, display_order);

CREATE INDEX idx_convert_config_audit_tenant_applied ON convert.config_audit_log USING btree (tenant_id, applied_at DESC);

CREATE INDEX idx_convert_config_audit_workspace_applied ON convert.config_audit_log USING btree (workspace_id, applied_at DESC);

CREATE INDEX idx_convert_copurchase_lookup ON convert.copurchase_edges USING btree (tenant_id, source_product_id, confidence DESC, cooccurrence_count DESC);

CREATE INDEX idx_convert_copurchase_target_variant ON convert.copurchase_edges USING btree (tenant_id, target_variant_id);

CREATE INDEX idx_convert_copurchase_workspace_lookup ON convert.copurchase_edges USING btree (workspace_id, source_product_id, confidence DESC, cooccurrence_count DESC);

CREATE INDEX idx_convert_copurchase_workspace_target_variant ON convert.copurchase_edges USING btree (workspace_id, target_variant_id);

CREATE INDEX idx_convert_experiments_tenant_status ON convert.experiments USING btree (tenant_id, status);

CREATE INDEX idx_convert_exposures_holdout_variants ON convert.experiment_exposures USING btree (tenant_id, experiment_key, variant_key) WHERE is_holdout;

CREATE INDEX idx_convert_exposures_tenant_exposed ON convert.experiment_exposures USING btree (tenant_id, exposed_at DESC);

CREATE INDEX idx_convert_exposures_tenant_order ON convert.experiment_exposures USING btree (tenant_id, order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_exposures_unconverted_cart ON convert.experiment_exposures USING btree (tenant_id, experiment_key, cart_token_hash) WHERE ((converted_at IS NULL) AND (cart_token_hash IS NOT NULL));

CREATE INDEX idx_convert_exposures_unconverted_cart_only ON convert.experiment_exposures USING btree (tenant_id, cart_token_hash) WHERE ((converted_at IS NULL) AND (cart_token_hash IS NOT NULL));

CREATE INDEX idx_convert_exposures_workspace_exposed ON convert.experiment_exposures USING btree (workspace_id, exposed_at DESC);

CREATE INDEX idx_convert_exposures_workspace_holdout_variants ON convert.experiment_exposures USING btree (workspace_id, experiment_key, variant_key) WHERE is_holdout;

CREATE INDEX idx_convert_exposures_workspace_order ON convert.experiment_exposures USING btree (workspace_id, order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_exposures_workspace_unconverted_cart_only ON convert.experiment_exposures USING btree (workspace_id, cart_token_hash) WHERE ((converted_at IS NULL) AND (cart_token_hash IS NOT NULL));

CREATE INDEX idx_convert_gdpr_redaction_audit_workspace ON convert.gdpr_redaction_audit USING btree (workspace_id, redacted_at DESC);

CREATE INDEX idx_convert_host_connections_tenant ON convert.host_connections USING btree (tenant_id);

CREATE INDEX idx_convert_hosted_survey_submissions_created ON convert.hosted_survey_submissions USING btree (created_at);

CREATE INDEX idx_convert_hosted_survey_submissions_tenant_order ON convert.hosted_survey_submissions USING btree (tenant_id, order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_hosted_survey_submissions_workspace_order ON convert.hosted_survey_submissions USING btree (workspace_id, order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_landing_pages_tenant_enabled ON convert.landing_pages USING btree (tenant_id, enabled);

CREATE INDEX idx_convert_order_receipts_tenant_checkout_token ON convert.order_receipts USING btree (tenant_id, checkout_token) WHERE (checkout_token IS NOT NULL);

CREATE INDEX idx_convert_order_receipts_tenant_order_token ON convert.order_receipts USING btree (tenant_id, order_token) WHERE (order_token IS NOT NULL);

CREATE INDEX idx_convert_order_receipts_workspace_checkout_token ON convert.order_receipts USING btree (workspace_id, checkout_token) WHERE (checkout_token IS NOT NULL);

CREATE INDEX idx_convert_order_receipts_workspace_order_token ON convert.order_receipts USING btree (workspace_id, order_token) WHERE (order_token IS NOT NULL);

CREATE INDEX idx_convert_pp_funnel_tenant_order ON convert.post_purchase_funnel_state USING btree (tenant_id, order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_pp_funnel_tenant_updated ON convert.post_purchase_funnel_state USING btree (tenant_id, updated_at);

CREATE INDEX idx_convert_pp_funnel_updated ON convert.post_purchase_funnel_state USING btree (updated_at);

CREATE INDEX idx_convert_pp_funnel_workspace_order ON convert.post_purchase_funnel_state USING btree (workspace_id, order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_pp_funnel_workspace_updated ON convert.post_purchase_funnel_state USING btree (workspace_id, updated_at);

CREATE INDEX idx_convert_pp_ledger_signed ON convert.post_purchase_changeset_ledger USING btree (signed_at);

CREATE INDEX idx_convert_pp_ledger_tenant_order ON convert.post_purchase_changeset_ledger USING btree (tenant_id, order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_pp_ledger_tenant_reference ON convert.post_purchase_changeset_ledger USING btree (tenant_id, reference_id);

CREATE INDEX idx_convert_pp_ledger_tenant_signed ON convert.post_purchase_changeset_ledger USING btree (tenant_id, signed_at);

CREATE INDEX idx_convert_pp_ledger_workspace_order ON convert.post_purchase_changeset_ledger USING btree (workspace_id, order_id) WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_pp_ledger_workspace_signed ON convert.post_purchase_changeset_ledger USING btree (workspace_id, signed_at);

CREATE INDEX idx_convert_promo_placements_tenant_kind ON convert.promo_placements USING btree (tenant_id, kind, enabled);

CREATE INDEX idx_convert_rulesets_tenant_enabled ON convert.rulesets USING btree (tenant_id, enabled);

CREATE INDEX idx_convert_survey_impressions_impressed ON convert.survey_impressions USING btree (impressed_at);

CREATE INDEX idx_convert_survey_impressions_tenant_impressed ON convert.survey_impressions USING btree (tenant_id, impressed_at DESC);

CREATE INDEX idx_convert_survey_impressions_tenant_order ON convert.survey_impressions USING btree (tenant_id, order_id);

CREATE INDEX idx_convert_survey_impressions_workspace_impressed ON convert.survey_impressions USING btree (workspace_id, impressed_at DESC);

CREATE INDEX idx_convert_survey_impressions_workspace_order ON convert.survey_impressions USING btree (workspace_id, order_id);

CREATE INDEX idx_convert_survey_responses_backfill ON convert.survey_responses USING btree (tenant_id, metafield_status, metafield_attempts, submitted_at) WHERE (metafield_status = ANY (ARRAY['failed'::text, 'pending'::text]));

CREATE INDEX idx_convert_survey_responses_follow_up_backfill ON convert.survey_responses USING btree (tenant_id, follow_up_metafield_status, follow_up_metafield_attempts, follow_up_submitted_at) WHERE ((follow_up_submitted_at IS NOT NULL) AND (follow_up_metafield_status = ANY (ARRAY['failed'::text, 'pending'::text])));

CREATE INDEX idx_convert_survey_responses_submitted ON convert.survey_responses USING btree (submitted_at);

CREATE INDEX idx_convert_survey_responses_tenant_order ON convert.survey_responses USING btree (tenant_id, order_id);

CREATE INDEX idx_convert_survey_responses_tenant_submitted ON convert.survey_responses USING btree (tenant_id, submitted_at DESC);

CREATE INDEX idx_convert_survey_responses_workspace_backfill ON convert.survey_responses USING btree (workspace_id, metafield_status, metafield_attempts, submitted_at) WHERE (metafield_status = ANY (ARRAY['failed'::text, 'pending'::text]));

CREATE INDEX idx_convert_survey_responses_workspace_follow_up_backfill ON convert.survey_responses USING btree (workspace_id, follow_up_metafield_status, follow_up_metafield_attempts, follow_up_submitted_at) WHERE ((follow_up_submitted_at IS NOT NULL) AND (follow_up_metafield_status = ANY (ARRAY['failed'::text, 'pending'::text])));

CREATE INDEX idx_convert_survey_responses_workspace_order ON convert.survey_responses USING btree (workspace_id, order_id);

CREATE INDEX idx_convert_survey_responses_workspace_submitted ON convert.survey_responses USING btree (workspace_id, submitted_at DESC);

CREATE INDEX idx_experiment_exposures_tenant_exp_cover ON convert.experiment_exposures USING btree (tenant_id, experiment_id, exposed_at DESC) INCLUDE (variant_key, converted_at, attributed_revenue_cents, currency_code, experiment_key, attributed_currency_code, monetary_unit_verified);

CREATE INDEX idx_experiment_exposures_workspace_exp_cover ON convert.experiment_exposures USING btree (workspace_id, experiment_id, exposed_at DESC) INCLUDE (variant_key, converted_at, attributed_revenue_cents, currency_code, experiment_key, attributed_currency_code, monetary_unit_verified);

CREATE INDEX idx_experiments_live_tenant_surface_slot ON convert.experiments USING btree (tenant_id, surface, slot, key) WHERE (status = ANY (ARRAY['running'::text, 'concluded'::text]));

CREATE INDEX idx_promo_placements_enabled_tenant_kind ON convert.promo_placements USING btree (tenant_id, kind, key) WHERE enabled;

CREATE INDEX idx_rulesets_enabled_tenant_key ON convert.rulesets USING btree (tenant_id, key) WHERE enabled;

CREATE UNIQUE INDEX uq_convert_blocks_workspace_key ON convert.blocks USING btree (workspace_id, key);

CREATE UNIQUE INDEX uq_convert_config_apply_receipts_workspace_key ON convert.config_apply_receipts USING btree (workspace_id, idempotency_key);

CREATE UNIQUE INDEX uq_convert_copurchase_edges_workspace_pair ON convert.copurchase_edges USING btree (workspace_id, source_product_id, target_variant_id);

CREATE UNIQUE INDEX uq_convert_copurchase_product_counts_workspace_prod ON convert.copurchase_product_counts USING btree (workspace_id, product_id);

CREATE UNIQUE INDEX uq_convert_copurchase_variant_counts_workspace_var ON convert.copurchase_variant_counts USING btree (workspace_id, variant_id);

CREATE UNIQUE INDEX uq_convert_events_rollup_daily_workspace_bucket ON convert.events_rollup_daily USING btree (workspace_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code);

CREATE UNIQUE INDEX uq_convert_experiments_workspace_experiment_id ON convert.experiments USING btree (workspace_id, experiment_id);

CREATE UNIQUE INDEX uq_convert_experiments_workspace_key ON convert.experiments USING btree (workspace_id, key);

CREATE UNIQUE INDEX uq_convert_exposures_workspace_exp_subject ON convert.experiment_exposures USING btree (workspace_id, experiment_key, subject_token_hash);

CREATE UNIQUE INDEX uq_convert_host_connections_shopify_active_shop ON convert.host_connections USING btree (lower(btrim(shop_domain, ' 	
'::text))) WHERE ((host = 'shopify'::text) AND (status = 'active'::text) AND (shop_domain IS NOT NULL));

CREATE UNIQUE INDEX uq_convert_host_connections_workspace_host_dep ON convert.host_connections USING btree (workspace_id, host, deployment);

CREATE UNIQUE INDEX uq_convert_hosted_survey_submissions_workspace_jti ON convert.hosted_survey_submissions USING btree (workspace_id, token_jti);

CREATE UNIQUE INDEX uq_convert_installed_app_extensions_workspace_slug ON convert.installed_app_extensions USING btree (workspace_id, app_slug);

CREATE UNIQUE INDEX uq_convert_landing_pages_workspace_key ON convert.landing_pages USING btree (workspace_id, key);

CREATE UNIQUE INDEX uq_convert_order_receipts_workspace_order ON convert.order_receipts USING btree (workspace_id, order_id);

CREATE UNIQUE INDEX uq_convert_pp_funnel_workspace_ref ON convert.post_purchase_funnel_state USING btree (workspace_id, reference_id);

CREATE UNIQUE INDEX uq_convert_pp_ledger_workspace_key ON convert.post_purchase_changeset_ledger USING btree (workspace_id, reference_id, funnel_key, step_key);

CREATE UNIQUE INDEX uq_convert_promo_placements_workspace_key ON convert.promo_placements USING btree (workspace_id, key);

CREATE UNIQUE INDEX uq_convert_quizzes_workspace_key ON convert.quizzes USING btree (workspace_id, key);

CREATE UNIQUE INDEX uq_convert_redacted_orders_workspace_hash ON convert.redacted_orders USING btree (workspace_id, order_id_hash);

CREATE UNIQUE INDEX uq_convert_rulesets_workspace_key ON convert.rulesets USING btree (workspace_id, key);

CREATE UNIQUE INDEX uq_convert_survey_impressions_workspace_key_order ON convert.survey_impressions USING btree (workspace_id, survey_key, order_id);

CREATE UNIQUE INDEX uq_convert_survey_questions_workspace_key ON convert.survey_questions USING btree (workspace_id, key);

CREATE UNIQUE INDEX uq_convert_survey_questions_workspace_survey_id ON convert.survey_questions USING btree (workspace_id, survey_id);

CREATE UNIQUE INDEX uq_convert_survey_responses_workspace_key_order ON convert.survey_responses USING btree (workspace_id, survey_key, order_id);

CREATE UNIQUE INDEX uq_convert_tenant_order_counters_workspace ON convert.tenant_order_counters USING btree (workspace_id);

CREATE INDEX idx_workflow_runs_claimable ON public.workflow_runs USING btree (status, wake_at, created_at) WHERE (status = ANY (ARRAY['queued'::text, 'sleeping'::text, 'waiting_signal'::text]));

CREATE INDEX idx_workflow_runs_claimable_workflow ON public.workflow_runs USING btree (workflow_name, status, wake_at, created_at) WHERE (status = ANY (ARRAY['queued'::text, 'sleeping'::text, 'waiting_signal'::text]));

CREATE INDEX idx_workflow_runs_leases ON public.workflow_runs USING btree (lease_expires_at) WHERE (status = 'running'::text);

CREATE INDEX idx_workflow_runs_running_workspace ON public.workflow_runs USING btree (workspace_id) WHERE (status = 'running'::text);

CREATE INDEX idx_workflow_signals_unconsumed ON public.workflow_signals USING btree (run_id, signal_name, signal_id) WHERE (consumed_at IS NULL);

CREATE TRIGGER mark_snapshot_changed AFTER INSERT OR DELETE OR UPDATE ON convert.blocks FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed();

CREATE TRIGGER mark_snapshot_changed AFTER INSERT OR DELETE OR UPDATE ON convert.experiments FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed();

CREATE TRIGGER mark_snapshot_changed AFTER INSERT OR DELETE OR UPDATE ON convert.promo_placements FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed();

CREATE TRIGGER mark_snapshot_changed AFTER INSERT OR DELETE OR UPDATE ON convert.quizzes FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed();

CREATE TRIGGER mark_snapshot_changed AFTER INSERT OR DELETE OR UPDATE ON convert.rulesets FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed();

CREATE TRIGGER mark_snapshot_changed AFTER INSERT OR DELETE OR UPDATE ON convert.survey_questions FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed();

CREATE TRIGGER notify_snapshot_changed AFTER DELETE OR UPDATE OF status, config_version, snapshot_revision ON convert.tenants FOR EACH ROW EXECUTE FUNCTION convert.notify_snapshot_changed();

CREATE TRIGGER sync_experiment_exposures_rollup_del AFTER DELETE ON convert.experiment_exposures REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION convert.sync_experiment_exposures_rollup_del();

CREATE TRIGGER sync_experiment_exposures_rollup_ins AFTER INSERT ON convert.experiment_exposures REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION convert.sync_experiment_exposures_rollup_ins();

CREATE TRIGGER sync_experiment_exposures_rollup_upd AFTER UPDATE ON convert.experiment_exposures REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION convert.sync_experiment_exposures_rollup_upd();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.blocks FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.config_apply_receipts FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.config_audit_log FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.copurchase_edges FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.copurchase_product_counts FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.copurchase_variant_counts FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.events_rollup_daily FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.experiment_exposures FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.experiment_exposures_rollup_daily FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.experiments FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.gdpr_redaction_audit FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.host_connections FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.hosted_survey_submissions FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.installed_app_extensions FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.landing_pages FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.order_receipts FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.post_purchase_changeset_ledger FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.post_purchase_funnel_state FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.promo_placements FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.quizzes FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.redacted_orders FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.rulesets FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.survey_impressions FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.survey_questions FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.survey_responses FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.tenant_order_counters FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.tenants FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id();

CREATE TRIGGER zz_guard_workspace_insert BEFORE INSERT ON convert.experiment_exposures FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('25002');

CREATE TRIGGER zz_guard_workspace_insert BEFORE INSERT ON convert.hosted_survey_submissions FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('25005');

CREATE TRIGGER zz_guard_workspace_insert BEFORE INSERT ON convert.survey_impressions FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('survey_impressions');

CREATE TRIGGER zz_guard_workspace_insert BEFORE INSERT ON convert.survey_responses FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('25004');

CREATE TRIGGER zz_guard_workspace_insert BEFORE INSERT ON convert.tenants FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('25001');

ALTER TABLE ONLY convert.blocks
    ADD CONSTRAINT blocks_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.blocks
    ADD CONSTRAINT blocks_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.config_apply_receipts
    ADD CONSTRAINT config_apply_receipts_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.config_apply_receipts
    ADD CONSTRAINT config_apply_receipts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.config_audit_log
    ADD CONSTRAINT config_audit_log_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE RESTRICT;

ALTER TABLE ONLY convert.config_audit_log
    ADD CONSTRAINT config_audit_log_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE RESTRICT;

ALTER TABLE ONLY convert.copurchase_edges
    ADD CONSTRAINT copurchase_edges_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.copurchase_edges
    ADD CONSTRAINT copurchase_edges_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.copurchase_product_counts
    ADD CONSTRAINT copurchase_product_counts_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.copurchase_product_counts
    ADD CONSTRAINT copurchase_product_counts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.copurchase_variant_counts
    ADD CONSTRAINT copurchase_variant_counts_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.copurchase_variant_counts
    ADD CONSTRAINT copurchase_variant_counts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.events_rollup_daily
    ADD CONSTRAINT events_rollup_daily_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.events_rollup_daily
    ADD CONSTRAINT events_rollup_daily_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.experiment_exposures_rollup_daily
    ADD CONSTRAINT experiment_exposures_rollup_daily_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.experiment_exposures_rollup_daily
    ADD CONSTRAINT experiment_exposures_rollup_daily_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.experiment_exposures
    ADD CONSTRAINT experiment_exposures_tenant_id_experiment_id_fkey FOREIGN KEY (tenant_id, experiment_id) REFERENCES convert.experiments(tenant_id, experiment_id) ON DELETE SET NULL (experiment_id);

ALTER TABLE ONLY convert.experiment_exposures
    ADD CONSTRAINT experiment_exposures_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.experiment_exposures
    ADD CONSTRAINT experiment_exposures_workspace_id_experiment_id_fkey FOREIGN KEY (workspace_id, experiment_id) REFERENCES convert.experiments(workspace_id, experiment_id) ON DELETE SET NULL (experiment_id);

ALTER TABLE ONLY convert.experiment_exposures
    ADD CONSTRAINT experiment_exposures_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.experiments
    ADD CONSTRAINT experiments_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.experiments
    ADD CONSTRAINT experiments_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.gdpr_redaction_audit
    ADD CONSTRAINT gdpr_redaction_audit_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE RESTRICT;

ALTER TABLE ONLY convert.gdpr_redaction_audit
    ADD CONSTRAINT gdpr_redaction_audit_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE RESTRICT;

ALTER TABLE ONLY convert.host_connections
    ADD CONSTRAINT host_connections_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.host_connections
    ADD CONSTRAINT host_connections_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.hosted_survey_submissions
    ADD CONSTRAINT hosted_survey_submissions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.hosted_survey_submissions
    ADD CONSTRAINT hosted_survey_submissions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.installed_app_extensions
    ADD CONSTRAINT installed_app_extensions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.installed_app_extensions
    ADD CONSTRAINT installed_app_extensions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.landing_pages
    ADD CONSTRAINT landing_pages_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.landing_pages
    ADD CONSTRAINT landing_pages_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.order_receipts
    ADD CONSTRAINT order_receipts_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.order_receipts
    ADD CONSTRAINT order_receipts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.post_purchase_changeset_ledger
    ADD CONSTRAINT post_purchase_changeset_ledger_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.post_purchase_changeset_ledger
    ADD CONSTRAINT post_purchase_changeset_ledger_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.post_purchase_funnel_state
    ADD CONSTRAINT post_purchase_funnel_state_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.post_purchase_funnel_state
    ADD CONSTRAINT post_purchase_funnel_state_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.promo_placements
    ADD CONSTRAINT promo_placements_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.promo_placements
    ADD CONSTRAINT promo_placements_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.quizzes
    ADD CONSTRAINT quizzes_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.quizzes
    ADD CONSTRAINT quizzes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.redacted_orders
    ADD CONSTRAINT redacted_orders_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.redacted_orders
    ADD CONSTRAINT redacted_orders_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.rulesets
    ADD CONSTRAINT rulesets_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.rulesets
    ADD CONSTRAINT rulesets_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.survey_impressions
    ADD CONSTRAINT survey_impressions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.survey_impressions
    ADD CONSTRAINT survey_impressions_tenant_id_survey_id_fkey FOREIGN KEY (tenant_id, survey_id) REFERENCES convert.survey_questions(tenant_id, survey_id) ON DELETE SET NULL (survey_id);

ALTER TABLE ONLY convert.survey_impressions
    ADD CONSTRAINT survey_impressions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.survey_impressions
    ADD CONSTRAINT survey_impressions_workspace_id_survey_id_fkey FOREIGN KEY (workspace_id, survey_id) REFERENCES convert.survey_questions(workspace_id, survey_id) ON DELETE SET NULL (survey_id);

ALTER TABLE ONLY convert.survey_questions
    ADD CONSTRAINT survey_questions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.survey_questions
    ADD CONSTRAINT survey_questions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.survey_responses
    ADD CONSTRAINT survey_responses_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.survey_responses
    ADD CONSTRAINT survey_responses_tenant_id_survey_id_fkey FOREIGN KEY (tenant_id, survey_id) REFERENCES convert.survey_questions(tenant_id, survey_id) ON DELETE SET NULL (survey_id);

ALTER TABLE ONLY convert.survey_responses
    ADD CONSTRAINT survey_responses_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.survey_responses
    ADD CONSTRAINT survey_responses_workspace_id_survey_id_fkey FOREIGN KEY (workspace_id, survey_id) REFERENCES convert.survey_questions(workspace_id, survey_id) ON DELETE SET NULL (survey_id);

ALTER TABLE ONLY convert.tenant_order_counters
    ADD CONSTRAINT tenant_order_counters_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE;

ALTER TABLE ONLY convert.tenant_order_counters
    ADD CONSTRAINT tenant_order_counters_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES convert.tenants(workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.workflow_signals
    ADD CONSTRAINT workflow_signals_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.workflow_runs(run_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.workflow_steps
    ADD CONSTRAINT workflow_steps_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.workflow_runs(run_id) ON DELETE CASCADE;

ALTER TABLE convert.blocks ENABLE ROW LEVEL SECURITY;

CREATE POLICY blocks_tenant_isolation ON convert.blocks USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.config_apply_receipts ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.config_audit_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY config_audit_log_tenant_isolation ON convert.config_audit_log USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.copurchase_edges ENABLE ROW LEVEL SECURITY;

CREATE POLICY copurchase_edges_tenant_isolation ON convert.copurchase_edges USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.copurchase_product_counts ENABLE ROW LEVEL SECURITY;

CREATE POLICY copurchase_product_counts_tenant_isolation ON convert.copurchase_product_counts USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.copurchase_variant_counts ENABLE ROW LEVEL SECURITY;

CREATE POLICY copurchase_variant_counts_tenant_isolation ON convert.copurchase_variant_counts USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.events_rollup_daily ENABLE ROW LEVEL SECURITY;

CREATE POLICY events_rollup_daily_tenant_isolation ON convert.events_rollup_daily USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.experiment_exposures ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.experiment_exposures_rollup_daily ENABLE ROW LEVEL SECURITY;

CREATE POLICY experiment_exposures_tenant_isolation ON convert.experiment_exposures USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.experiments ENABLE ROW LEVEL SECURITY;

CREATE POLICY experiments_tenant_isolation ON convert.experiments USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.gdpr_redaction_audit ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.host_connections ENABLE ROW LEVEL SECURITY;

CREATE POLICY host_connections_tenant_isolation ON convert.host_connections USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.hosted_survey_submissions ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.installed_app_extensions ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.landing_pages ENABLE ROW LEVEL SECURITY;

CREATE POLICY landing_pages_tenant_isolation ON convert.landing_pages USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.order_receipts ENABLE ROW LEVEL SECURITY;

CREATE POLICY order_receipts_tenant_isolation ON convert.order_receipts USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.post_purchase_changeset_ledger ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.post_purchase_funnel_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.promo_placements ENABLE ROW LEVEL SECURITY;

CREATE POLICY promo_placements_tenant_isolation ON convert.promo_placements USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.quizzes ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.redacted_orders ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.rulesets ENABLE ROW LEVEL SECURITY;

CREATE POLICY rulesets_tenant_isolation ON convert.rulesets USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.survey_impressions ENABLE ROW LEVEL SECURITY;

CREATE POLICY survey_impressions_tenant_isolation ON convert.survey_impressions USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.survey_questions ENABLE ROW LEVEL SECURITY;

CREATE POLICY survey_questions_tenant_isolation ON convert.survey_questions USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.survey_responses ENABLE ROW LEVEL SECURITY;

CREATE POLICY survey_responses_tenant_isolation ON convert.survey_responses USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.config_apply_receipts USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.experiment_exposures_rollup_daily USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.gdpr_redaction_audit USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.hosted_survey_submissions USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.installed_app_extensions USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.post_purchase_changeset_ledger USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.post_purchase_funnel_state USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.quizzes USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.redacted_orders USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON convert.tenant_order_counters USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

ALTER TABLE convert.tenant_order_counters ENABLE ROW LEVEL SECURITY;

ALTER TABLE convert.tenants ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenants_tenant_isolation ON convert.tenants USING ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))) WITH CHECK ((workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id)));

CREATE POLICY tenant_isolation ON public.workflow_runs USING ((workspace_id = (( SELECT public.archway_tenant_id() AS archway_tenant_id))::text)) WITH CHECK ((workspace_id = (( SELECT public.archway_tenant_id() AS archway_tenant_id))::text));

CREATE POLICY tenant_isolation ON public.workflow_signals USING ((EXISTS ( SELECT 1
   FROM public.workflow_runs r
  WHERE ((r.run_id = workflow_signals.run_id) AND (r.workspace_id = (( SELECT public.archway_tenant_id() AS archway_tenant_id))::text))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.workflow_runs r
  WHERE ((r.run_id = workflow_signals.run_id) AND (r.workspace_id = (( SELECT public.archway_tenant_id() AS archway_tenant_id))::text)))));

CREATE POLICY tenant_isolation ON public.workflow_steps USING ((EXISTS ( SELECT 1
   FROM public.workflow_runs r
  WHERE ((r.run_id = workflow_steps.run_id) AND (r.workspace_id = (( SELECT public.archway_tenant_id() AS archway_tenant_id))::text))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.workflow_runs r
  WHERE ((r.run_id = workflow_steps.run_id) AND (r.workspace_id = (( SELECT public.archway_tenant_id() AS archway_tenant_id))::text)))));

ALTER TABLE public.workflow_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.workflow_signals ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.workflow_steps ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_worker_queue ON public.workflow_runs TO convert_workflow_worker USING (true) WITH CHECK (true);

CREATE POLICY workflow_worker_queue ON public.workflow_signals TO convert_workflow_worker USING (true) WITH CHECK (true);

CREATE POLICY workflow_worker_queue ON public.workflow_steps TO convert_workflow_worker USING (true) WITH CHECK (true);
