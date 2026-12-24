import type { DbClient } from "@archwayai/convert-db";

export interface LiftKey {
  readonly rollupDate: string;
  readonly experimentKey: string;
  readonly currencyCode: string;
}

/**
 * Experiment-level rollup rows use an empty block key, so impressions recorded at render time and orders
 * attributed from webhooks land on the same row.
 */
export const EXPERIMENT_ROLLUP_BLOCK_KEY = "";

/**
 * Experiment rollup rows are written under one global lock hierarchy, shared by render batches
 * (`recordExposuresBatchDetailed`), order attribution, the daily lift refresh, and migration 0020's exposure
 * rollup triggers:
 *
 *   1.  `convert.experiment_exposures` rows, in (experiment_key, subject_token_hash) "C" order;
 *   2a. `convert.rollup_tenant:<tenant>` transaction advisory lock: SHARED when touching 1..64 distinct
 *       (experiment_key, cohort_day) keys, or EXCLUSIVE when touching > 64 keys (matching migration 0020's
 *       triggers so neither side ever upgrades SHARED -> EXCLUSIVE and bulk operations such as `shop/redact`
 *       use 1 lock slot instead of exhausting `max_locks_per_transaction` shared memory);
 *   2b. one transaction advisory lock per touched (tenant, experiment, cohort day), in (experiment_key "C", day)
 *       order, taken only when 2a is SHARED (1..64 keys);
 *   3.  `convert.events_rollup_daily` and `convert.experiment_exposures_rollup_daily` rows.
 *
 * Step 2 serializes every write to an experiment-day's rollup rows whatever its currency and whether the rows exist
 * yet, so two writers never meet at step 3 holding rows of the same experiment-day.
 *
 * Returns a `rollup_locks` CTE taking those advisory locks for the distinct (experiment_key, cohort_date) pairs of the
 * `source` FROM item, whose `cohort_date` is a `date` or a 'YYYY-MM-DD' text. A consumer forces it before writing
 * rollups with `cross join (select count(*) from rollup_locks)`; `materialized` keeps it from being inlined.
 */
export function rollupLocksCte(tenantParam: string, source: string): string {
  return `rollup_keys as materialized (
       select k.experiment_key, k.cohort_day
       from (select distinct experiment_key, to_char(cohort_date::date, 'YYYY-MM-DD') as cohort_day
             from ${source}) k
       order by k.experiment_key collate "C", k.cohort_day
     ), rollup_key_stats as materialized (
       select count(*)::bigint as key_count from rollup_keys
     ), rollup_tenant_lock as materialized (
       select case
                when key_count > 64 then pg_advisory_xact_lock(hashtextextended(
                  'convert.rollup_tenant:' || lower(${tenantParam}::uuid::text), 0))
                else pg_advisory_xact_lock_shared(hashtextextended(
                  'convert.rollup_tenant:' || lower(${tenantParam}::uuid::text), 0))
              end as locked,
              key_count
       from rollup_key_stats
       where key_count > 0
     ), rollup_locks as materialized (
       select pg_advisory_xact_lock(hashtextextended(
                'convert.rollup:' || lower(${tenantParam}::uuid::text) || ':' || d.experiment_key || ':' || d.cohort_day, 0))
                as locked
       from rollup_tenant_lock t
       cross join rollup_keys d
       where t.key_count <= 64
       union all
       select t.locked
       from rollup_tenant_lock t
       where t.key_count > 64
     )`;
}

/** Takes step 2 of the rollup lock hierarchy (see `rollupLocksCte`) for callers that write no exposures. */
export async function lockExperimentRollups(
  client: DbClient,
  tenantId: string,
  keys: readonly { readonly experimentKey: string; readonly rollupDate: string }[],
): Promise<void> {
  if (keys.length === 0) return;
  await client.query(
    `with ${rollupLocksCte("$1", "unnest($2::text[], $3::text[]) as u(experiment_key, cohort_date)")}
     select count(*) from rollup_locks`,
    [tenantId, keys.map((k) => k.experimentKey), keys.map((k) => k.rollupDate)],
  );
}

/**
 * The experiment's holdout variants: the ones its definition declares, plus the ones its exposures recorded as
 * holdout, so attribution keeps working after the experiment row is deleted.
 *
 * `select distinct variant_key` over the exposures reads every holdout row of the experiment; a recursive
 * walk of `idx_convert_exposures_holdout_variants` (migration 0011) instead costs one index descent per
 * distinct holdout variant, of which an experiment has one or two however many orders it has taken.
 */
async function holdoutVariantKeys(
  client: DbClient,
  tenantId: string,
  experimentKey: string,
): Promise<Set<string>> {
  const res = await client.query<{ variant_key: string }>(
    `with recursive holdout_exposed as (
       ( select e.variant_key from convert.experiment_exposures e
         where e.tenant_id = $1 and e.experiment_key = $2 and e.is_holdout
         order by e.variant_key asc limit 1 )
       union all
       select next_v.variant_key from holdout_exposed he
       cross join lateral (
         select e.variant_key from convert.experiment_exposures e
         where e.tenant_id = $1 and e.experiment_key = $2 and e.is_holdout
           and e.variant_key > he.variant_key
         order by e.variant_key asc limit 1 ) as next_v
     )
     select v->>'variantKey' as variant_key
     from convert.experiments x, jsonb_array_elements(x.variants_json) v
     where x.tenant_id = $1 and x.key = $2 and coalesce((v->>'isHoldout')::boolean, false)
     union
     select variant_key from holdout_exposed`,
    [tenantId, experimentKey],
  );
  return new Set(res.rows.map((row) => row.variant_key));
}

/**
 * Recomputes incremental revenue for one experiment-day, locking its rows in one fixed order so concurrent refreshes
 * of the same day queue instead of deadlocking: each treatment row earns its attributed revenue minus
 * its impressions times the holdout's revenue per impression. Holdout rows are the baseline (zero). With no holdout
 * impressions there is no baseline, so incremental revenue stays zero.
 */
export async function refreshExperimentLift(
  client: DbClient,
  tenantId: string,
  key: LiftKey,
): Promise<void> {
  const holdouts = await holdoutVariantKeys(client, tenantId, key.experimentKey);
  const rows = await client.query<{
    slot: string;
    surface: string;
    variant_key: string;
    impressions: string;
    attributed_revenue_cents: string;
  }>(
    `select surface, slot, variant_key, impressions::text, attributed_revenue_cents::text
     from convert.events_rollup_daily
     where tenant_id = $1 and rollup_date = $2 and experiment_key = $3
       and currency_code = $4 and block_key = $5
     order by surface, slot, variant_key
     for update`,
    [tenantId, key.rollupDate, key.experimentKey, key.currencyCode, EXPERIMENT_ROLLUP_BLOCK_KEY],
  );

  let holdoutRevenue = 0;
  let holdoutImpressions = 0;
  for (const row of rows.rows) {
    if (holdouts.has(row.variant_key)) {
      holdoutRevenue += Number(row.attributed_revenue_cents);
      holdoutImpressions += Number(row.impressions);
    }
  }
  const revenuePerImpression = holdoutImpressions > 0 ? holdoutRevenue / holdoutImpressions : 0;

  if (rows.rows.length === 0) return;

  // One batched UPDATE however many surface/slot/variant rows the day has.
  const incremental = rows.rows.map((row) =>
    holdouts.has(row.variant_key) || holdoutImpressions === 0
      ? 0
      : Math.round(
          Number(row.attributed_revenue_cents) - Number(row.impressions) * revenuePerImpression,
        ),
  );
  await client.query(
    `update convert.events_rollup_daily d
        set incremental_revenue_cents = u.incremental_revenue_cents, updated_at = now()
       from unnest($2::text[], $3::text[], $4::text[], $5::bigint[])
         as u(surface, slot, variant_key, incremental_revenue_cents)
      where d.tenant_id = $1 and d.rollup_date = $6 and d.surface = u.surface and d.slot = u.slot
        and d.block_key = $7 and d.experiment_key = $8 and d.variant_key = u.variant_key
        and d.currency_code = $9`,
    [
      tenantId,
      rows.rows.map((row) => row.surface),
      rows.rows.map((row) => row.slot),
      rows.rows.map((row) => row.variant_key),
      incremental,
      key.rollupDate,
      EXPERIMENT_ROLLUP_BLOCK_KEY,
      key.experimentKey,
      key.currencyCode,
    ],
  );
}
