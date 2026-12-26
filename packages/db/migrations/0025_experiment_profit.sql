-- A settlement owner opts an experiment key into profit checks independently of editable profiles.
-- Keeping the key across profile removal prevents a re-import from dropping its requirement.
CREATE TABLE convert.experiment_profit_policies (
  tenant_id uuid NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  experiment_key text NOT NULL CHECK (experiment_key <> ''),
  currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  max_age_seconds integer NOT NULL CHECK (max_age_seconds > 0),
  min_win_probability double precision NOT NULL CHECK (min_win_probability BETWEEN 0.5 AND 1),
  PRIMARY KEY (tenant_id, experiment_key)
);

-- One cumulative settlement per receipt. NULL cost invalidates a prior estimate until reconciled.
CREATE TABLE convert.order_profit (
  tenant_id uuid NOT NULL,
  order_id text NOT NULL,
  currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  gross_cents bigint NOT NULL CHECK (gross_cents >= 0),
  discount_cents bigint NOT NULL CHECK (discount_cents BETWEEN 0 AND gross_cents),
  refunded_cents bigint NOT NULL CHECK (refunded_cents >= 0),
  cogs_cents bigint CHECK (cogs_cents >= 0),
  as_of timestamptz NOT NULL CHECK (isfinite(as_of)),
  PRIMARY KEY (tenant_id, order_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES convert.order_receipts(tenant_id, order_id) ON DELETE CASCADE
);

ALTER TABLE convert.experiment_profit_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.experiment_profit_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON convert.experiment_profit_policies
  USING (tenant_id = convert.current_tenant_id()) WITH CHECK (tenant_id = convert.current_tenant_id());
ALTER TABLE convert.order_profit ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.order_profit FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON convert.order_profit
  USING (tenant_id = convert.current_tenant_id()) WITH CHECK (tenant_id = convert.current_tenant_id());
REVOKE ALL ON convert.experiment_profit_policies, convert.order_profit FROM PUBLIC, convert_app;
GRANT SELECT ON convert.experiment_profit_policies, convert.order_profit TO convert_app;

-- Serialize external changes with the tenant lock already held during config writes and promotion.
-- Replayed snapshots cannot move a settled balance backwards or double-count a partial refund.
CREATE FUNCTION convert.check_profit_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM convert.tenants WHERE tenant_id = NEW.tenant_id AND status <> 'uninstalled' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement requires an installed tenant' USING ERRCODE = '22023';
  END IF;
  IF TG_TABLE_NAME = 'order_profit' THEN
    IF NEW.as_of > clock_timestamp() THEN
      RAISE EXCEPTION 'Settlement timestamp is in the future' USING ERRCODE = '22023';
    END IF;
    IF TG_OP = 'UPDATE' THEN
      IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
      IF NEW.as_of <= OLD.as_of OR NEW.refunded_cents < OLD.refunded_cents THEN
        RAISE EXCEPTION 'Settlement must advance without losing refunds' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER check_profit_update BEFORE INSERT OR UPDATE ON convert.order_profit
  FOR EACH ROW EXECUTE FUNCTION convert.check_profit_update();
CREATE TRIGGER check_profit_policy BEFORE INSERT OR UPDATE ON convert.experiment_profit_policies
  FOR EACH ROW EXECUTE FUNCTION convert.check_profit_update();

-- Return only per-arm totals, using the same snapshot and exposure window as the decision.
-- No policy means conversion-only. A policy with no qualifying records remains blocked.
CREATE FUNCTION convert.experiment_profit_evidence(p_tenant uuid, p_key text, p_days integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  policy convert.experiment_profit_policies%ROWTYPE;
BEGIN
  SELECT * INTO policy FROM convert.experiment_profit_policies
    WHERE tenant_id = p_tenant AND experiment_key = p_key;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN (
    WITH observations AS (
      SELECT e.variant_key, e.is_holdout, e.order_id, e.converted_at IS NOT NULL AS converted,
        e.currency_code IS DISTINCT FROM policy.currency_code AS mixed,
        p.order_id IS NULL OR p.cogs_cents IS NULL AS missing,
        p.as_of < statement_timestamp() - make_interval(secs => policy.max_age_seconds)
          OR p.as_of < r.ordered_at OR p.as_of > statement_timestamp() AS stale,
        e.converted_at <= e.exposed_at OR e.converted_at IS DISTINCT FROM r.ordered_at
          OR NOT e.monetary_unit_verified
          OR e.attributed_revenue_cents IS DISTINCT FROM r.subtotal_cents
          OR e.attributed_currency_code IS DISTINCT FROM policy.currency_code
          OR r.currency_code IS DISTINCT FROM policy.currency_code
          OR p.currency_code IS DISTINCT FROM policy.currency_code
          OR p.gross_cents - p.discount_cents IS DISTINCT FROM r.subtotal_cents AS mismatch,
        p.gross_cents, p.discount_cents, p.refunded_cents, p.cogs_cents,
        r.subtotal_cents::numeric - p.refunded_cents - p.cogs_cents AS net
      FROM convert.experiment_exposures e
      LEFT JOIN convert.order_receipts r ON e.converted_at IS NOT NULL
        AND r.tenant_id = e.tenant_id AND r.order_id = e.order_id
      LEFT JOIN convert.order_profit p ON p.tenant_id = r.tenant_id AND p.order_id = r.order_id
      WHERE e.tenant_id = p_tenant AND e.experiment_key = p_key
        AND e.exposed_at >= now() - make_interval(days => p_days)
    ), arms AS (
      SELECT variant_key AS "variantKey", is_holdout AS "isHoldout", count(*) AS exposures, count(*) FILTER (WHERE converted) AS orders,
        coalesce(sum(gross_cents),0) AS "grossRevenueCents",
        coalesce(sum(discount_cents),0) AS "discountCostCents",
        coalesce(sum(refunded_cents),0) AS "refundedCents",
        coalesce(sum(cogs_cents),0) AS "cogsCents",
        coalesce(sum(net * net),0) AS "sumSquaredNetContributionCents"
      FROM observations GROUP BY variant_key, is_holdout
    )
    SELECT jsonb_build_object(
      'currencyCode', policy.currency_code, 'minWinProbability', policy.min_win_probability,
      'error', CASE
        WHEN bool_or(converted AND missing) THEN 'profit_incomplete'
        WHEN bool_or(converted AND stale) THEN 'profit_stale'
        WHEN bool_or(mixed OR (converted AND mismatch)) OR
          count(*) FILTER (WHERE converted) <> count(DISTINCT order_id) FILTER (WHERE converted) THEN 'profit_mismatch'
        WHEN count(*) FILTER (WHERE converted) = 0 THEN 'profit_incomplete'
      END,
      'arms', coalesce((SELECT jsonb_agg(arms) FROM arms), '[]'::jsonb)
    ) FROM observations
  );
END $$;
REVOKE ALL ON FUNCTION convert.experiment_profit_evidence(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.experiment_profit_evidence(uuid, text, integer) TO convert_app;

-- As in 0022, only a full shop purge removes installation-scoped policy keys.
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
  DELETE FROM convert.experiment_profit_policies WHERE tenant_id = p_tenant_id;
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
