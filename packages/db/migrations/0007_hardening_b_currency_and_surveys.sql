-- The backfills below must see every tenant's rows across FORCE ROW LEVEL SECURITY. Setting row_security = off
-- needs SUPERUSER or BYPASSRLS, so a restricted role fails loudly here instead of silently updating zero rows.
SET LOCAL row_security = off;

-- A conversion's revenue is in the order's currency, which can differ from the currency the exposure was shown in.
-- Conversions recorded before this migration scaled revenue by a fixed 100, which is only exact for 2-decimal
-- currencies; monetary_unit_verified = false marks the ones whose unit cannot be trusted. Rows written after the
-- migration store exact ISO-4217 minor units and keep the default.
ALTER TABLE convert.experiment_exposures
  ADD COLUMN IF NOT EXISTS attributed_currency_code TEXT,
  ADD COLUMN IF NOT EXISTS monetary_unit_verified BOOLEAN NOT NULL DEFAULT true;

UPDATE convert.experiment_exposures e
   SET attributed_currency_code = r.currency_code
  FROM convert.order_receipts r
 WHERE e.tenant_id = r.tenant_id
   AND e.order_id = r.order_id
   AND e.converted_at IS NOT NULL
   AND e.attributed_currency_code IS NULL;

UPDATE convert.experiment_exposures
   SET monetary_unit_verified = false
 WHERE converted_at IS NOT NULL
   AND (
     coalesce(attributed_currency_code, currency_code) IS NULL
     OR coalesce(attributed_currency_code, currency_code) IN (
       'BHD','BIF','CLF','CLP','DJF','GNF','IQD','ISK','JOD','JPY','KMF',
       'KRW','KWD','LYD','OMR','PYG','RWF','TND','UGX','UYI','UYW','VND',
       'VUV','XAF','XOF','XPF'
     )
   );

-- Historical rollups multiplied revenue by a fixed 100. Align non-2-decimal currencies to exact ISO-4217 minor
-- units so old and new rows cannot mix when experiment lift is refreshed. Rows that would overflow BIGINT are left as is.
UPDATE convert.events_rollup_daily
   SET attributed_revenue_cents = round(attributed_revenue_cents::numeric / 100)::bigint,
       incremental_revenue_cents = round(incremental_revenue_cents::numeric / 100)::bigint,
       sum_sq_revenue_cents = round(sum_sq_revenue_cents / 10000)
 WHERE currency_code IN ('BIF','CLP','DJF','GNF','ISK','JPY','KMF','KRW','PYG','RWF','UGX','UYI','VND','VUV','XAF','XOF','XPF');

UPDATE convert.events_rollup_daily
   SET attributed_revenue_cents = attributed_revenue_cents * 10,
       incremental_revenue_cents = incremental_revenue_cents * 10,
       sum_sq_revenue_cents = sum_sq_revenue_cents * 100
 WHERE currency_code IN ('BHD','IQD','JOD','KWD','LYD','OMR','TND')
   AND abs(attributed_revenue_cents) <= 922337203685477580
   AND abs(incremental_revenue_cents) <= 922337203685477580;

UPDATE convert.events_rollup_daily
   SET attributed_revenue_cents = attributed_revenue_cents * 100,
       incremental_revenue_cents = incremental_revenue_cents * 100,
       sum_sq_revenue_cents = sum_sq_revenue_cents * 10000
 WHERE currency_code IN ('CLF','UYW')
   AND abs(attributed_revenue_cents) <= 92233720368547758
   AND abs(incremental_revenue_cents) <= 92233720368547758;

-- Follow-up metafield delivery mirrors the primary answer's lease and attempt tracking.
ALTER TABLE convert.survey_responses
  ADD COLUMN IF NOT EXISTS follow_up_metafield_claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS follow_up_metafield_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (follow_up_metafield_attempts >= 0),
  ADD COLUMN IF NOT EXISTS follow_up_metafield_written_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_convert_survey_responses_follow_up_backfill
  ON convert.survey_responses (tenant_id, follow_up_metafield_status, follow_up_metafield_attempts, follow_up_submitted_at)
  WHERE follow_up_submitted_at IS NOT NULL AND follow_up_metafield_status IN ('failed', 'pending');
