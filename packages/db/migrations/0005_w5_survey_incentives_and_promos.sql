ALTER TABLE convert.survey_questions
  ADD COLUMN incentive_json JSONB CHECK (incentive_json IS NULL OR jsonb_typeof(incentive_json) = 'object');

-- A retry needs a fresh lease without changing the original submission time, and attempt
-- tracking prevents permanently failing rows from starving newer recoverable rows.
ALTER TABLE convert.survey_responses
  ADD COLUMN metafield_claimed_at TIMESTAMPTZ,
  ADD COLUMN metafield_attempts INTEGER NOT NULL DEFAULT 0 CHECK (metafield_attempts >= 0),
  ADD CONSTRAINT chk_survey_responses_claimed_only_when_pending
    CHECK (metafield_claimed_at IS NULL OR metafield_status = 'pending');

CREATE INDEX IF NOT EXISTS idx_convert_survey_responses_backfill
  ON convert.survey_responses (tenant_id, metafield_status, metafield_attempts, submitted_at)
  WHERE metafield_status IN ('failed', 'pending');

CREATE TABLE convert.promo_placements (
  promo_id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('promo_bar', 'promo_overlay')),
  enabled BOOLEAN NOT NULL DEFAULT true,
  config_json JSONB NOT NULL CHECK (jsonb_typeof(config_json) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key)
);

CREATE INDEX idx_convert_promo_placements_tenant_kind
  ON convert.promo_placements (tenant_id, kind, enabled);

ALTER TABLE convert.promo_placements ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.promo_placements FORCE ROW LEVEL SECURITY;
CREATE POLICY promo_placements_tenant_isolation ON convert.promo_placements
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE convert.survey_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.survey_questions FORCE ROW LEVEL SECURITY;
ALTER TABLE convert.survey_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.survey_responses FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON convert.promo_placements, convert.survey_questions, convert.survey_responses TO convert_app;
