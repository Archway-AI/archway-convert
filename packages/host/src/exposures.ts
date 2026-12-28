import type { DbClient } from "@archwayai/convert-db";
import { EXPERIMENT_ROLLUP_BLOCK_KEY, rollupLocksCte } from "./lift.ts";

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

export interface NewExposure {
  readonly experimentKey: string;
  readonly exposureHash: string;
}

const byAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One row per (experiment, subject), in (experimentKey, exposureHash) ASCII order. Merging duplicates keeps the first
 * record but takes the first non-null order id, so one statement never touches a row twice (PostgreSQL 21000) and
 * concurrent batches always lock exposure keys in the same order (no deadlock).
 */
function canonicalExposures(exposures: readonly ExposureRecord[]): ExposureRecord[] {
  const merged = new Map<string, ExposureRecord>();
  for (const exposure of exposures) {
    const key = `${exposure.experimentKey}\0${exposure.exposureHash}`;
    const first = merged.get(key);
    if (!first) merged.set(key, exposure);
    else if (first.orderId === null && exposure.orderId !== null)
      merged.set(key, { ...first, orderId: exposure.orderId });
  }
  return [...merged.values()].toSorted(
    (a, b) => byAscii(a.experimentKey, b.experimentKey) || byAscii(a.exposureHash, b.exposureHash),
  );
}

/**
 * Records exposures for one or more (experiment, subject) pairs and increments their daily rollup impressions
 * in a single PostgreSQL CTE round-trip. Migration 0024 adds a second unique index on workspace_id that the
 * tenant_id conflict target cannot arbitrate. Serialize first inserts on the same keys before taking exposure
 * row locks, then follow the existing rollup lock hierarchy (`rollupLocksCte`). A repeat exposure of the same subject
 * only backfills a missing `order_id` on an unconverted exposure, never overwrites an established one, and never
 * counts a second impression.
 * Pass overlapping work as one batch per transaction so all keys are acquired in one order and the
 * transaction never needs to upgrade a shared tenant lock to exclusive.
 * Returns the (experiment, subject) pairs newly exposed by this call.
 */
export async function recordExposuresBatchDetailed(
  client: DbClient,
  tenantId: string,
  input: readonly ExposureRecord[],
): Promise<ReadonlyArray<NewExposure>> {
  if (input.length === 0) {
    return [];
  }
  const exposures = canonicalExposures(input);
  // As with rollup locks, large batches take one exclusive tenant lock to bound shared lock memory.
  const lockPerExposure = exposures.length <= 64;
  const res = await client.query<{ experiment_key: string; subject_token_hash: string }>(
    `with exposure_locks as materialized (
       select case when shared_lock then pg_advisory_xact_lock_shared(lock_id)
                   else pg_advisory_xact_lock(lock_id) end
       from (
         select 0 as lock_level, $14::boolean as shared_lock,
                hashtextextended('convert.exposure_tenant:' || $1::uuid::text, 0) as lock_id
         union all
         select 1, false, hashtextextended(
                  'convert.exposure:' || $1::uuid::text || ':' || k.experiment_key || ':' || k.subject_token_hash, 0)
         from unnest($3::text[], $6::text[]) as k(experiment_key, subject_token_hash)
         where $14::boolean
         order by lock_level, lock_id
       ) ordered_keys
     ), upserted as (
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
       cross join (select count(*) from exposure_locks) _exposure_locked
       order by x.experiment_key collate "C", x.subject_token_hash collate "C"
       on conflict (tenant_id, experiment_key, subject_token_hash)
       do update set order_id = excluded.order_id
       where convert.experiment_exposures.order_id is null
         and convert.experiment_exposures.converted_at is null
         and excluded.order_id is not null
       returning experiment_key, subject_token_hash, variant_key, slot, surface, currency_code,
                 (exposed_at at time zone 'utc')::date as cohort_date,
                 (xmax = 0) as was_inserted
     ), inserted as (
       select experiment_key, subject_token_hash, variant_key, slot, surface, currency_code, cohort_date
       from upserted
       where was_inserted
     ), ${rollupLocksCte("$1", "inserted")}, rolled as (
       insert into convert.events_rollup_daily
         (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code, impressions)
       select $1, i.cohort_date, i.surface, i.slot, $13, i.experiment_key, i.variant_key, i.currency_code,
              count(*)::bigint
       from inserted i
       cross join (select count(*) from rollup_locks) _locked
       group by i.cohort_date, i.surface, i.slot, i.experiment_key, i.variant_key, i.currency_code
       order by i.cohort_date, i.surface, i.slot, i.experiment_key, i.variant_key, i.currency_code
       on conflict (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code)
       do update set impressions = convert.events_rollup_daily.impressions + excluded.impressions, updated_at = now()
     )
     select experiment_key, subject_token_hash from inserted`,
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
      lockPerExposure,
    ],
  );
  return res.rows.map((row) => ({
    experimentKey: row.experiment_key,
    exposureHash: row.subject_token_hash,
  }));
}

/** `recordExposuresBatchDetailed`, reduced to the experiment keys first exposed by this call. */
export async function recordExposuresBatch(
  client: DbClient,
  tenantId: string,
  exposures: readonly ExposureRecord[],
): Promise<ReadonlySet<string>> {
  const rows = await recordExposuresBatchDetailed(client, tenantId, exposures);
  return new Set(rows.map((row) => row.experimentKey));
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
