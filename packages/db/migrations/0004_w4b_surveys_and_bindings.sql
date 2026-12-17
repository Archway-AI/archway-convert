ALTER TABLE convert.survey_questions
  ADD COLUMN IF NOT EXISTS question_type TEXT NOT NULL DEFAULT 'single_choice'
    CHECK (question_type IN ('single_choice', 'multi_response', 'nps', 'open_ended', 'date')),
  ADD COLUMN IF NOT EXISTS target_product_ids TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS target_countries TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS max_selections INTEGER CHECK (max_selections IS NULL OR (max_selections >= 1 AND max_selections <= 20));

ALTER TABLE convert.survey_responses
  ADD COLUMN IF NOT EXISTS selected_option_keys TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS nps_score SMALLINT CHECK (nps_score BETWEEN 0 AND 10),
  ADD COLUMN IF NOT EXISTS date_answer DATE,
  ADD COLUMN IF NOT EXISTS response_position INTEGER CHECK (response_position >= 0),
  ADD COLUMN IF NOT EXISTS submit_delta_ms INTEGER CHECK (submit_delta_ms >= 0),
  ADD COLUMN IF NOT EXISTS attributed_revenue_cents BIGINT CHECK (attributed_revenue_cents >= 0),
  ADD COLUMN IF NOT EXISTS currency_code TEXT CHECK (currency_code IS NULL OR currency_code ~ '^[A-Z]{3}$'),
  ADD COLUMN IF NOT EXISTS utm_source TEXT,
  ADD COLUMN IF NOT EXISTS utm_campaign TEXT,
  ADD COLUMN IF NOT EXISTS coupon_code TEXT;

ALTER TABLE convert.events_rollup_daily
  ADD COLUMN IF NOT EXISTS sum_sq_revenue_cents NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (sum_sq_revenue_cents >= 0);

ALTER TABLE convert.experiments
  ADD COLUMN IF NOT EXISTS guardrails_json JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(guardrails_json) = 'object');
ALTER TABLE convert.landing_pages
  ADD COLUMN IF NOT EXISTS bindings_json JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(bindings_json) = 'object');

-- Existing tenant policies cover every column, including the additions above.
ALTER TABLE convert.survey_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.survey_questions FORCE ROW LEVEL SECURITY;
ALTER TABLE convert.survey_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.survey_responses FORCE ROW LEVEL SECURITY;
ALTER TABLE convert.events_rollup_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.events_rollup_daily FORCE ROW LEVEL SECURITY;
ALTER TABLE convert.experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.experiments FORCE ROW LEVEL SECURITY;
ALTER TABLE convert.landing_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.landing_pages FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON convert.survey_questions, convert.survey_responses,
  convert.events_rollup_daily, convert.experiments, convert.landing_pages TO convert_app;
