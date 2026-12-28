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

export const PG_BIGINT_MIN = -(1n << 63n);
export const PG_BIGINT_MAX = (1n << 63n) - 1n;

/**
 * Exact ties-toward-+Infinity rounding of `n / d` for `d > 0n` (matches JS `Math.round` without binary float drift).
 */
export function roundRatioHalfUp(n: bigint, d: bigint): bigint {
  if (d <= 0n) {
    throw new RangeError("Denominator must be a positive bigint");
  }
  const q = n / d;
  const r = n % d;
  if (r >= 0n) {
    return 2n * r >= d ? q + 1n : q;
  }
  // For negative n, JS BigInt truncates toward zero so r is in (-d, 0].
  // Ties at -0.5 (2*r === -d) round toward +Infinity -> q; strictly below -0.5 (2*r < -d) rounds down -> q - 1n.
  return 2n * r < -d ? q - 1n : q;
}

/**
 * Exact BigInt incremental revenue for one rollup row against its experiment-day holdout baseline.
 * Guards signed 64-bit PostgreSQL `bigint` bounds before binding.
 */
export function computeIncrementalRevenueCents(
  attributedRevenueCents: bigint,
  impressions: bigint,
  holdoutRevenueCents: bigint,
  holdoutImpressions: bigint,
  isHoldout: boolean,
): bigint {
  if (isHoldout || holdoutImpressions <= 0n) return 0n;
  const inc = roundRatioHalfUp(
    attributedRevenueCents * holdoutImpressions - impressions * holdoutRevenueCents,
    holdoutImpressions,
  );
  if (inc < PG_BIGINT_MIN || inc > PG_BIGINT_MAX) {
    throw new RangeError(`Incremental revenue ${inc.toString()} exceeds PostgreSQL bigint range`);
  }
  return inc;
}

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Holdout variants for every experiment in `experimentKeys`: the ones each definition declares, plus the ones its
 * exposures recorded as holdout, so attribution keeps working after the experiment row is deleted.
 *
 * `select distinct variant_key` over the exposures reads every holdout row of each experiment; a recursive walk of
 * `idx_convert_exposures_holdout_variants` (migration 0011) instead costs one index descent per distinct
 * `(experiment_key, holdout_variant_key)` across the entire batch.
 */
async function holdoutVariantKeysBatch(
  client: DbClient,
  tenantId: string,
  experimentKeys: readonly string[],
): Promise<Map<string, Set<string>>> {
  const res = await client.query<{ experiment_key: string; variant_key: string }>(
    `with recursive holdout_exposed as (
       select t.experiment_key, first_v.variant_key
       from unnest($2::text[]) as t(experiment_key)
       cross join lateral (
         select e.variant_key
         from convert.experiment_exposures e
         where e.workspace_id = $1 and e.experiment_key = t.experiment_key and e.is_holdout
         order by e.variant_key asc
         limit 1
       ) as first_v
       union all
       select he.experiment_key, next_v.variant_key
       from holdout_exposed he
       cross join lateral (
         select e.variant_key
         from convert.experiment_exposures e
         where e.workspace_id = $1 and e.experiment_key = he.experiment_key and e.is_holdout
           and e.variant_key > he.variant_key
         order by e.variant_key asc
         limit 1
       ) as next_v
     )
     select x.key as experiment_key, v->>'variantKey' as variant_key
     from convert.experiments x
     cross join lateral jsonb_array_elements(x.variants_json) v
     where x.workspace_id = $1 and x.key = any($2::text[])
       and coalesce((v->>'isHoldout')::boolean, false)
     union
     select experiment_key, variant_key from holdout_exposed`,
    [tenantId, experimentKeys],
  );
  const byExperiment = new Map<string, Set<string>>();
  for (const row of res.rows) {
    let set = byExperiment.get(row.experiment_key);
    if (!set) {
      set = new Set();
      byExperiment.set(row.experiment_key, set);
    }
    set.add(row.variant_key);
  }
  return byExperiment;
}

/**
 * Recomputes incremental revenue for a batch of experiment-days in at most 3 statements (independent of batch size),
 * locking their rows in one deterministic global order so concurrent refreshes queue instead of deadlocking: each
 * treatment row earns its attributed revenue minus its impressions times the holdout's revenue per impression. Holdout
 * rows are the baseline (zero). With no holdout impressions there is no baseline, so incremental revenue stays zero.
 */
export async function refreshExperimentLiftBatch(
  client: DbClient,
  tenantId: string,
  keys: readonly LiftKey[],
): Promise<void> {
  if (keys.length === 0) return;

  const deduped = new Map<string, LiftKey>();
  for (const key of keys) {
    const composite = `${key.rollupDate}\0${key.experimentKey}\0${key.currencyCode}`;
    if (!deduped.has(composite)) deduped.set(composite, key);
  }
  const sortedKeys = [...deduped.values()].toSorted(
    (a, b) =>
      asciiCompare(a.rollupDate, b.rollupDate) ||
      asciiCompare(a.experimentKey, b.experimentKey) ||
      asciiCompare(a.currencyCode, b.currencyCode),
  );
  const distinctExperiments = [...new Set(sortedKeys.map((k) => k.experimentKey))].toSorted(
    asciiCompare,
  );

  // Query 1: holdout variants for all distinct experiments in one loose index scan + JSONB read.
  const holdoutsByExperiment = await holdoutVariantKeysBatch(client, tenantId, distinctExperiments);

  // Query 2: lock every touched rollup row in one deterministic order across the batch.
  const rows = await client.query<{
    rollup_date: string;
    experiment_key: string;
    currency_code: string;
    surface: string;
    slot: string;
    variant_key: string;
    impressions: string;
    attributed_revenue_cents: string;
  }>(
    `select to_char(d.rollup_date, 'YYYY-MM-DD') as rollup_date,
            d.experiment_key,
            d.currency_code,
            d.surface,
            d.slot,
            d.variant_key,
            d.impressions::text,
            d.attributed_revenue_cents::text
     from convert.events_rollup_daily d
     join unnest($2::date[], $3::text[], $4::text[]) as k(rollup_date, experiment_key, currency_code)
       on d.rollup_date = k.rollup_date
      and d.experiment_key = k.experiment_key
      and d.currency_code = k.currency_code
     where d.workspace_id = $1
       and d.block_key = $5
     order by d.rollup_date,
              d.experiment_key collate "C",
              d.currency_code collate "C",
              d.surface collate "C",
              d.slot collate "C",
              d.variant_key collate "C"
     for update of d`,
    [
      tenantId,
      sortedKeys.map((k) => k.rollupDate),
      sortedKeys.map((k) => k.experimentKey),
      sortedKeys.map((k) => k.currencyCode),
      EXPERIMENT_ROLLUP_BLOCK_KEY,
    ],
  );

  if (rows.rows.length === 0) return;

  type RollupRow = (typeof rows.rows)[number];
  const groups = new Map<string, { experimentKey: string; rows: RollupRow[] }>();
  for (const row of rows.rows) {
    const composite = `${row.rollup_date}\0${row.experiment_key}\0${row.currency_code}`;
    let group = groups.get(composite);
    if (!group) {
      group = { experimentKey: row.experiment_key, rows: [] };
      groups.set(composite, group);
    }
    group.rows.push(row);
  }

  const updateDates: string[] = [];
  const updateSurfaces: string[] = [];
  const updateSlots: string[] = [];
  const updateExperiments: string[] = [];
  const updateVariants: string[] = [];
  const updateCurrencies: string[] = [];
  const updateIncrementals: string[] = [];

  for (const group of groups.values()) {
    const holdouts = holdoutsByExperiment.get(group.experimentKey);
    let holdoutRevenue = 0n;
    let holdoutImpressions = 0n;
    for (const row of group.rows) {
      if (holdouts?.has(row.variant_key)) {
        holdoutRevenue += BigInt(row.attributed_revenue_cents);
        holdoutImpressions += BigInt(row.impressions);
      }
    }

    for (const row of group.rows) {
      const inc = computeIncrementalRevenueCents(
        BigInt(row.attributed_revenue_cents),
        BigInt(row.impressions),
        holdoutRevenue,
        holdoutImpressions,
        holdouts?.has(row.variant_key) ?? false,
      );
      updateDates.push(row.rollup_date);
      updateSurfaces.push(row.surface);
      updateSlots.push(row.slot);
      updateExperiments.push(row.experiment_key);
      updateVariants.push(row.variant_key);
      updateCurrencies.push(row.currency_code);
      updateIncrementals.push(inc.toString());
    }
  }

  // Query 3: single batched UPDATE across every row of every touched experiment-day.
  await client.query(
    `update convert.events_rollup_daily d
        set incremental_revenue_cents = u.incremental_revenue_cents, updated_at = now()
       from unnest($2::date[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::bigint[])
         as u(rollup_date, surface, slot, experiment_key, variant_key, currency_code, incremental_revenue_cents)
      where d.workspace_id = $1
        and d.rollup_date = u.rollup_date
        and d.surface = u.surface
        and d.slot = u.slot
        and d.block_key = $9
        and d.experiment_key = u.experiment_key
        and d.variant_key = u.variant_key
        and d.currency_code = u.currency_code`,
    [
      tenantId,
      updateDates,
      updateSurfaces,
      updateSlots,
      updateExperiments,
      updateVariants,
      updateCurrencies,
      updateIncrementals,
      EXPERIMENT_ROLLUP_BLOCK_KEY,
    ],
  );
}

/** Recomputes incremental revenue for one experiment-day. */
export async function refreshExperimentLift(
  client: DbClient,
  tenantId: string,
  key: LiftKey,
): Promise<void> {
  await refreshExperimentLiftBatch(client, tenantId, [key]);
}
