-- Wave 2 runtime performance:
-- 1. PostgreSQL LISTEN/NOTIFY push invalidation on convert.tenants snapshot/status changes.
-- 2. Daily pre-aggregated experiment exposure rollups for fast exact 365-day analytics overview reads.

-- Bound DDL/backfill lock waits so migration fails fast instead of piling up live traffic behind a slow query.
SET LOCAL lock_timeout = '10s';

-- Backfill below must read every tenant's experiment_exposures across FORCE ROW LEVEL SECURITY.
-- Matches migration 0008: requires a SUPERUSER or BYPASSRLS migration role so restricted roles fail loudly.
SET LOCAL row_security = off;

-- 1. Push invalidation channel for WorkspaceSnapshot caches.
-- Child table triggers (blocks, rulesets, experiments, promo_placements, survey_questions, quizzes) already
-- update convert.tenants.snapshot_revision via convert.mark_snapshot_changed(). Emitting NOTIFY from
-- convert.tenants catches both child-table changes (deduplicated per transaction by PostgreSQL) and direct
-- status/config_version/snapshot_revision updates (e.g. pausing or uninstalling a tenant).
-- Lock order matches live transactions (purgeShop, redact_customer_orders, checkout-blocks): convert.tenants first,
-- convert.experiment_exposures second.
CREATE OR REPLACE FUNCTION convert.notify_snapshot_changed() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_catalog.pg_notify('convert_snapshot_changed', OLD.tenant_id::pg_catalog.text);
  ELSE
    PERFORM pg_catalog.pg_notify('convert_snapshot_changed', NEW.tenant_id::pg_catalog.text);
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER notify_snapshot_changed
  AFTER UPDATE OF status, config_version, snapshot_revision OR DELETE ON convert.tenants
  FOR EACH ROW EXECUTE FUNCTION convert.notify_snapshot_changed();

-- 2. Daily experiment exposure rollup table matching loadAnalyticsOverview grouping dimensions exactly.
CREATE TABLE IF NOT EXISTS convert.experiment_exposures_rollup_daily (
  tenant_id            pg_catalog.uuid NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  rollup_date          pg_catalog.date NOT NULL,
  experiment_key       pg_catalog.text NOT NULL,
  variant_key          pg_catalog.text NOT NULL,
  currency_code        pg_catalog.text,
  conversion_currency  pg_catalog.text,
  unit_verified        pg_catalog.bool NOT NULL,
  exposures            pg_catalog.int8 NOT NULL CHECK (exposures >= 0),
  orders               pg_catalog.int8 NOT NULL CHECK (orders >= 0),
  revenue_cents        pg_catalog.numeric NOT NULL DEFAULT 0,
  sum_sq_revenue_cents pg_catalog.numeric NOT NULL DEFAULT 0,
  CONSTRAINT uq_convert_experiment_exposures_rollup_daily
    UNIQUE NULLS NOT DISTINCT (
      tenant_id,
      rollup_date,
      experiment_key,
      variant_key,
      currency_code,
      conversion_currency,
      unit_verified
    )
);

ALTER TABLE convert.experiment_exposures_rollup_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.experiment_exposures_rollup_daily FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.experiment_exposures_rollup_daily;
CREATE POLICY tenant_isolation ON convert.experiment_exposures_rollup_daily
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON convert.experiment_exposures_rollup_daily TO convert_app;

-- Global rollup lock hierarchy (aligned with rollupLocksCte in packages/host/src/lift.ts):
--   1.  convert.experiment_exposures rows, in (experiment_key, subject_token_hash) "C" order
--   2a. convert.rollup_tenant:<tenant> advisory lock (SHARED for normal <=64 experiment-day writes;
--       EXCLUSIVE for bulk >64 experiment-day writes such as shop/redact, using 1 lock slot instead of
--       exhausting max_locks_per_transaction shared memory with 10k+ per-day advisory locks)
--   2b. convert.rollup:<tenant>:<experiment>:<day> advisory locks (only when holding 2a SHARED)
--   3.  convert.experiment_exposures_rollup_daily and convert.events_rollup_daily rows.
CREATE OR REPLACE FUNCTION convert.sync_experiment_exposures_rollup_ins() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_key_count pg_catalog.int8 := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM new_rows) THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*) INTO v_key_count
  FROM (
    SELECT DISTINCT
      e.tenant_id,
      e.experiment_key,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM new_rows e
  ) d;

  IF v_key_count > 64 THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.tenant_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.tenant_id FROM new_rows e ORDER BY e.tenant_id) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.tenant_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.tenant_id FROM new_rows e ORDER BY e.tenant_id) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.tenant_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.tenant_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT DISTINCT
          e.tenant_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM new_rows e
      ) k
      ORDER BY k.tenant_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  INSERT INTO convert.experiment_exposures_rollup_daily (
    tenant_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency,
    unit_verified, exposures, orders, revenue_cents, sum_sq_revenue_cents
  )
  SELECT
    s.tenant_id,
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
      e.tenant_id,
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
    s.tenant_id,
    s.rollup_date,
    s.experiment_key COLLATE "C",
    s.variant_key COLLATE "C",
    s.currency_code COLLATE "C" NULLS FIRST,
    s.conversion_currency COLLATE "C" NULLS FIRST,
    s.unit_verified
  ON CONFLICT ON CONSTRAINT uq_convert_experiment_exposures_rollup_daily
  DO UPDATE SET
    exposures = convert.experiment_exposures_rollup_daily.exposures + EXCLUDED.exposures,
    orders = convert.experiment_exposures_rollup_daily.orders + EXCLUDED.orders,
    revenue_cents = convert.experiment_exposures_rollup_daily.revenue_cents + EXCLUDED.revenue_cents,
    sum_sq_revenue_cents = convert.experiment_exposures_rollup_daily.sum_sq_revenue_cents + EXCLUDED.sum_sq_revenue_cents;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION convert.sync_experiment_exposures_rollup_upd() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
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
        e.tenant_id,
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
        e.tenant_id,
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
      s.tenant_id,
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
    SELECT e.tenant_id, e.experiment_key, pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM old_rows e
    UNION
    SELECT e.tenant_id, e.experiment_key, pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM new_rows e
  ) d;

  IF v_key_count > 64 THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.tenant_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.tenant_id
      FROM (SELECT e.tenant_id FROM old_rows e UNION SELECT e.tenant_id FROM new_rows e) k
      ORDER BY k.tenant_id
    ) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.tenant_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.tenant_id
      FROM (SELECT e.tenant_id FROM old_rows e UNION SELECT e.tenant_id FROM new_rows e) k
      ORDER BY k.tenant_id
    ) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.tenant_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.tenant_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT
          e.tenant_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM old_rows e
        UNION
        SELECT
          e.tenant_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM new_rows e
      ) k
      ORDER BY k.tenant_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  -- Seed any new destination buckets missing from the rollup table so the sorted FOR UPDATE below locks all buckets uniformly.
  INSERT INTO convert.experiment_exposures_rollup_daily (
    tenant_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency,
    unit_verified, exposures, orders, revenue_cents, sum_sq_revenue_cents
  )
  SELECT
    s.tenant_id,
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
      e.tenant_id,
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
       WHERE r.tenant_id = e.tenant_id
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
    s.tenant_id,
    s.rollup_date,
    s.experiment_key COLLATE "C",
    s.variant_key COLLATE "C",
    s.currency_code COLLATE "C" NULLS FIRST,
    s.conversion_currency COLLATE "C" NULLS FIRST,
    s.unit_verified
  ON CONFLICT ON CONSTRAINT uq_convert_experiment_exposures_rollup_daily DO NOTHING;

  WITH deltas AS (
    SELECT
      tenant_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified,
      pg_catalog.sum(d_exposures)::pg_catalog.int8 AS d_exposures,
      pg_catalog.sum(d_orders)::pg_catalog.int8 AS d_orders,
      pg_catalog.sum(d_revenue)::pg_catalog.numeric AS d_revenue,
      pg_catalog.sum(d_squares)::pg_catalog.numeric AS d_squares
    FROM (
      SELECT
        e.tenant_id,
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
        e.tenant_id,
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
      s.tenant_id,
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
      r.tenant_id,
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
      ON r.tenant_id = d.tenant_id
     AND r.rollup_date = d.rollup_date
     AND r.experiment_key = d.experiment_key
     AND r.variant_key = d.variant_key
     AND r.currency_code IS NOT DISTINCT FROM d.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM d.conversion_currency
     AND r.unit_verified = d.unit_verified
    ORDER BY
      r.tenant_id,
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
   WHERE r.tenant_id = l.tenant_id
     AND r.rollup_date = l.rollup_date
     AND r.experiment_key = l.experiment_key
     AND r.variant_key = l.variant_key
     AND r.currency_code IS NOT DISTINCT FROM l.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM l.conversion_currency
     AND r.unit_verified = l.unit_verified;

  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION convert.sync_experiment_exposures_rollup_del() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_key_count pg_catalog.int8 := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM old_rows) THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*) INTO v_key_count
  FROM (
    SELECT DISTINCT
      e.tenant_id,
      e.experiment_key,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM old_rows e
  ) d;

  IF v_key_count > 64 THEN
    -- Bulk deletes (such as shop/redact spanning 10k+ experiment-days) acquire one exclusive tenant rollup lock
    -- instead of thousands of per-day advisory locks that could exhaust PostgreSQL's shared lock table (53200).
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.tenant_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.tenant_id FROM old_rows e ORDER BY e.tenant_id) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.tenant_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.tenant_id FROM old_rows e ORDER BY e.tenant_id) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.tenant_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.tenant_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT DISTINCT
          e.tenant_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM old_rows e
      ) k
      ORDER BY k.tenant_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  WITH deltas AS (
    SELECT
      e.tenant_id,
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
      r.tenant_id,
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
      ON r.tenant_id = d.tenant_id
     AND r.rollup_date = d.rollup_date
     AND r.experiment_key = d.experiment_key
     AND r.variant_key = d.variant_key
     AND r.currency_code IS NOT DISTINCT FROM d.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM d.conversion_currency
     AND r.unit_verified = d.unit_verified
    ORDER BY
      r.tenant_id,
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
   WHERE r.tenant_id = l.tenant_id
     AND r.rollup_date = l.rollup_date
     AND r.experiment_key = l.experiment_key
     AND r.variant_key = l.variant_key
     AND r.currency_code IS NOT DISTINCT FROM l.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM l.conversion_currency
     AND r.unit_verified = l.unit_verified;

  RETURN NULL;
END
$$;

-- Block concurrent writes to experiment_exposures while backfilling and attaching the triggers atomically.
-- SHARE ROW EXCLUSIVE matches CREATE OR REPLACE TRIGGER so no lock upgrade occurs inside the transaction.
LOCK TABLE convert.experiment_exposures IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO convert.experiment_exposures_rollup_daily (
  tenant_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency,
  unit_verified, exposures, orders, revenue_cents, sum_sq_revenue_cents
)
SELECT
  e.tenant_id,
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
FROM convert.experiment_exposures e
GROUP BY 1, 2, 3, 4, 5, 6, 7
ON CONFLICT ON CONSTRAINT uq_convert_experiment_exposures_rollup_daily DO NOTHING;

CREATE OR REPLACE TRIGGER sync_experiment_exposures_rollup_ins
  AFTER INSERT ON convert.experiment_exposures
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION convert.sync_experiment_exposures_rollup_ins();

CREATE OR REPLACE TRIGGER sync_experiment_exposures_rollup_upd
  AFTER UPDATE ON convert.experiment_exposures
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION convert.sync_experiment_exposures_rollup_upd();

CREATE OR REPLACE TRIGGER sync_experiment_exposures_rollup_del
  AFTER DELETE ON convert.experiment_exposures
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION convert.sync_experiment_exposures_rollup_del();
