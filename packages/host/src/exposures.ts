import type { DbClient } from "@archwayai/convert-db";
import { EXPERIMENT_ROLLUP_BLOCK_KEY } from "./lift.ts";

export interface ExposureRecord {
  readonly experimentKey: string;
  readonly experimentId: string | null;
  readonly variantKey: string;
  readonly isHoldout: boolean;
  /** Domain-separated HMAC of the subject token (rules-engine `computeExposureHash`). Never the raw token. */
  readonly exposureHash: string;
  /** `hashCartToken` of the cart token, the key orders/create attribution matches on. */
  readonly cartTokenHash: string | null;
  readonly orderId: string | null;
  readonly surface: string;
  readonly slot: string;
  readonly currencyCode: string;
  readonly subtotalCents: number;
}

/**
 * Records exposures for one or more (experiment, subject) pairs and increments their daily rollup impressions
 * in a single PostgreSQL CTE round-trip. Deterministic ordering prevents multi-experiment rollup deadlocks.
 * A repeat exposure of the same subject only backfills a missing `order_id` on an unconverted exposure, never
 * overwrites an established one, and never counts a second impression.
 * Returns the set of experiment keys that were newly exposed in this call.
 */
export async function recordExposuresBatch(
  client: DbClient,
  tenantId: string,
  exposures: readonly ExposureRecord[],
): Promise<ReadonlySet<string>> {
  if (exposures.length === 0) {
    return new Set();
  }
  const res = await client.query<{ experiment_key: string }>(
    `with upserted as (
       insert into convert.experiment_exposures
         (tenant_id, experiment_id, experiment_key, variant_key, is_holdout, subject_token_hash,
          cart_token_hash, order_id, slot, currency_code, subtotal_cents, surface)
       select $1, x.experiment_id, x.experiment_key, x.variant_key, x.is_holdout, x.subject_token_hash,
              x.cart_token_hash, x.order_id, x.slot, x.currency_code, x.subtotal_cents, x.surface
       from unnest(
         $2::uuid[], $3::text[], $4::text[], $5::boolean[], $6::text[],
         $7::text[], $8::text[], $9::text[], $10::text[], $11::bigint[], $12::text[]
       ) as x(experiment_id, experiment_key, variant_key, is_holdout, subject_token_hash,
              cart_token_hash, order_id, slot, currency_code, subtotal_cents, surface)
       on conflict (tenant_id, experiment_key, subject_token_hash)
       do update set order_id = excluded.order_id
       where convert.experiment_exposures.order_id is null
         and convert.experiment_exposures.converted_at is null
         and excluded.order_id is not null
       returning experiment_key, variant_key, slot, surface, currency_code,
                 (exposed_at at time zone 'utc')::date as cohort_date,
                 (xmax = 0) as was_inserted
     ), inserted as (
       select experiment_key, variant_key, slot, surface, currency_code, cohort_date
       from upserted
       where was_inserted
     ), rolled as (
       insert into convert.events_rollup_daily
         (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code, impressions)
       select $1, cohort_date, surface, slot, $13, experiment_key, variant_key, currency_code, count(*)::bigint
       from inserted
       group by cohort_date, surface, slot, experiment_key, variant_key, currency_code
       order by cohort_date, surface, slot, experiment_key, variant_key, currency_code
       on conflict (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code)
       do update set impressions = convert.events_rollup_daily.impressions + excluded.impressions, updated_at = now()
     )
     select experiment_key from inserted`,
    [
      tenantId,
      exposures.map((e) => e.experimentId),
      exposures.map((e) => e.experimentKey),
      exposures.map((e) => e.variantKey),
      exposures.map((e) => e.isHoldout),
      exposures.map((e) => e.exposureHash),
      exposures.map((e) => e.cartTokenHash),
      exposures.map((e) => e.orderId),
      exposures.map((e) => e.slot),
      exposures.map((e) => e.currencyCode),
      exposures.map((e) => e.subtotalCents),
      exposures.map((e) => e.surface),
      EXPERIMENT_ROLLUP_BLOCK_KEY,
    ],
  );
  return new Set(res.rows.map((row) => row.experiment_key));
}

/**
 * Records one exposure per (experiment, subject) and counts it as one impression on the rollup row of the exposure's
 * own UTC date, the cohort date its conversion is later attributed to. A repeat render of the same subject changes
 * nothing. Returns true when the exposure is new.
 */
export async function recordExposure(
  client: DbClient,
  tenantId: string,
  exposure: ExposureRecord,
): Promise<boolean> {
  const inserted = await recordExposuresBatch(client, tenantId, [exposure]);
  return inserted.has(exposure.experimentKey);
}
