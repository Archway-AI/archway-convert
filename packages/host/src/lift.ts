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

async function holdoutVariantKeys(
  client: DbClient,
  tenantId: string,
  experimentKey: string,
): Promise<Set<string>> {
  const res = await client.query<{ variant_key: string }>(
    `select v->>'variantKey' as variant_key
     from convert.experiments x, jsonb_array_elements(x.variants_json) v
     where x.tenant_id = $1 and x.key = $2 and coalesce((v->>'isHoldout')::boolean, false)
     union
     select distinct variant_key from convert.experiment_exposures
     where tenant_id = $1 and experiment_key = $2 and is_holdout`,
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
