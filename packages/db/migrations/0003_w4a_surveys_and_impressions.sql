-- Retain historical impressions when the configured survey is removed.
CREATE TABLE convert.survey_impressions (
  impression_id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  survey_id UUID,
  survey_key TEXT NOT NULL,
  order_id TEXT NOT NULL,
  surface TEXT NOT NULL DEFAULT 'thank_you' CHECK (surface IN ('thank_you', 'order_status')),
  slot TEXT NOT NULL DEFAULT 'thank_you_after_details',
  impressed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, survey_key, order_id),
  FOREIGN KEY (tenant_id, survey_id)
    REFERENCES convert.survey_questions(tenant_id, survey_id)
    ON DELETE SET NULL (survey_id)
);

CREATE INDEX idx_convert_survey_impressions_tenant_impressed
  ON convert.survey_impressions (tenant_id, impressed_at DESC);

ALTER TABLE convert.survey_impressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.survey_impressions FORCE ROW LEVEL SECURITY;
CREATE POLICY survey_impressions_tenant_isolation ON convert.survey_impressions
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON convert.survey_impressions TO convert_app;

ALTER TABLE convert.survey_questions
  ADD COLUMN IF NOT EXISTS follow_up_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS exclude_order_tags TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE convert.survey_responses
  ADD COLUMN IF NOT EXISTS follow_up_option_key TEXT,
  ADD COLUMN IF NOT EXISTS follow_up_text TEXT,
  ADD COLUMN IF NOT EXISTS follow_up_submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS follow_up_metafield_status TEXT
    CHECK (follow_up_metafield_status IS NULL OR follow_up_metafield_status IN
      ('pending', 'pending_approval', 'written', 'failed', 'skipped')),
  ADD COLUMN IF NOT EXISTS follow_up_approval_request_id TEXT;

CREATE INDEX IF NOT EXISTS idx_convert_exposures_tenant_exposed
  ON convert.experiment_exposures (tenant_id, exposed_at DESC);

CREATE INDEX IF NOT EXISTS idx_convert_copurchase_target_variant
  ON convert.copurchase_edges (tenant_id, target_variant_id);
