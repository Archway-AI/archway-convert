-- Include the durable key as well as the arm metrics. Historical exposures keep
-- this key when removing an experiment sets its experiment_id to NULL.
CREATE INDEX IF NOT EXISTS idx_experiment_exposures_tenant_exp_cover
  ON convert.experiment_exposures (tenant_id, experiment_id, exposed_at DESC)
  INCLUDE (variant_key, converted_at, attributed_revenue_cents, currency_code, experiment_key);

-- Keep wide JSON definitions out of B-tree tuples. The tenant status/version
-- probe already uses tenants_pkey (tenant_id).
CREATE INDEX IF NOT EXISTS idx_blocks_enabled_tenant_surface_slot
  ON convert.blocks (tenant_id, surface, slot, display_order, key)
  WHERE enabled;

CREATE INDEX IF NOT EXISTS idx_promo_placements_enabled_tenant_kind
  ON convert.promo_placements (tenant_id, kind, key)
  WHERE enabled;

CREATE INDEX IF NOT EXISTS idx_rulesets_enabled_tenant_key
  ON convert.rulesets (tenant_id, key)
  WHERE enabled;

CREATE INDEX IF NOT EXISTS idx_experiments_live_tenant_surface_slot
  ON convert.experiments (tenant_id, surface, slot, key)
  WHERE status IN ('running', 'concluded');

-- Direct edits outside profile application can change definitions without
-- advancing config_version. Record a distinct token once per writing transaction.
ALTER TABLE convert.tenants ADD COLUMN IF NOT EXISTS snapshot_revision BIGINT NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION convert.mark_snapshot_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  revision bigint := pg_current_xact_id()::text::bigint;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    UPDATE convert.tenants SET snapshot_revision = revision
      WHERE tenant_id = NEW.tenant_id AND snapshot_revision <> revision;
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.tenant_id <> NEW.tenant_id) THEN
    UPDATE convert.tenants SET snapshot_revision = revision
      WHERE tenant_id = OLD.tenant_id AND snapshot_revision <> revision;
  END IF;
  RETURN NULL;
END
$$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['blocks', 'rulesets', 'experiments', 'promo_placements', 'survey_questions']
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER mark_snapshot_changed AFTER INSERT OR UPDATE OR DELETE ON convert.%I
       FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed()', tbl
    );
  END LOOP;
END
$$;
