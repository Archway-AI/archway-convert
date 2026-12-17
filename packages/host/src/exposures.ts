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
 * Records one exposure per (experiment, subject) and counts it as one impression on the rollup row of the exposure's
 * own UTC date, the cohort date its conversion is later attributed to. A repeat render of the same subject changes
 * nothing. Returns true when the exposure is new.
 */
export async function recordExposure(
  client: DbClient,
  tenantId: string,
  exposure: ExposureRecord,
): Promise<boolean> {
  const inserted = await client.query<{ cohort_date: string }>(
    `insert into convert.experiment_exposures
       (tenant_id, experiment_id, experiment_key, variant_key, is_holdout, subject_token_hash,
        cart_token_hash, order_id, slot, currency_code, subtotal_cents, surface)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict (tenant_id, experiment_key, subject_token_hash) do nothing
     returning to_char((exposed_at at time zone 'utc')::date, 'YYYY-MM-DD') as cohort_date`,
    [
      tenantId,
      exposure.experimentId,
      exposure.experimentKey,
      exposure.variantKey,
      exposure.isHoldout,
      exposure.exposureHash,
      exposure.cartTokenHash,
      exposure.orderId,
      exposure.slot,
      exposure.currencyCode,
      exposure.subtotalCents,
      exposure.surface,
    ],
  );
  const cohortDate = inserted.rows[0]?.cohort_date;
  if (cohortDate === undefined) {
    return false;
  }
  await client.query(
    `insert into convert.events_rollup_daily
       (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code, impressions)
     values ($1, $8::date, $2, $3, $4, $5, $6, $7, 1)
     on conflict (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code)
     do update set impressions = convert.events_rollup_daily.impressions + 1, updated_at = now()`,
    [
      tenantId,
      exposure.surface,
      exposure.slot,
      EXPERIMENT_ROLLUP_BLOCK_KEY,
      exposure.experimentKey,
      exposure.variantKey,
      exposure.currencyCode,
      cohortDate,
    ],
  );
  return true;
}
