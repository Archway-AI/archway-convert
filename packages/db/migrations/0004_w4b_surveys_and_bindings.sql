ALTER TABLE convert.survey_questions
  ADD COLUMN question_type TEXT NOT NULL DEFAULT 'single_choice'
    CHECK (question_type IN ('single_choice', 'multi_response', 'nps', 'open_ended', 'date')),
  ADD COLUMN target_product_ids TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN target_countries TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE convert.survey_responses
  ADD COLUMN selected_option_keys TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN nps_score SMALLINT CHECK (nps_score BETWEEN 0 AND 10),
  ADD COLUMN date_answer DATE,
  ADD COLUMN response_position INTEGER CHECK (response_position >= 0),
  ADD COLUMN submit_delta_ms INTEGER CHECK (submit_delta_ms >= 0),
  ADD COLUMN attributed_revenue_cents BIGINT CHECK (attributed_revenue_cents >= 0),
  ADD COLUMN currency_code TEXT,
  ADD COLUMN utm_source TEXT,
  ADD COLUMN utm_campaign TEXT,
  ADD COLUMN coupon_code TEXT;

ALTER TABLE convert.events_rollup_daily
  ADD COLUMN sum_sq_revenue_cents NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (sum_sq_revenue_cents >= 0);

ALTER TABLE convert.experiments ADD COLUMN guardrails_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE convert.landing_pages ADD COLUMN bindings_json JSONB NOT NULL DEFAULT '{}'::jsonb;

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
