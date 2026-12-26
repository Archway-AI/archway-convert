import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
}

function nodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodes)];
}

/** Plans one statement under default planner settings, as the FORCE RLS convert_app role, with real execution. */
async function explain(db: TestDb, tenantId: string, sql: string, params: unknown[]) {
  return withTenantTransaction(db.pool, tenantId, async (client) => {
    const settings = await client.query<{ name: string; setting: string }>(
      "select name, setting from pg_settings where name in ('enable_seqscan','enable_indexscan','enable_bitmapscan')",
    );
    for (const { name, setting } of settings.rows) expect(setting, name).toBe("on");
    const res = await client.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
      `explain (analyze, buffers, format json) ${sql}`,
      params,
    );
    return nodes(res.rows[0]!["QUERY PLAN"][0].Plan);
  });
}

function expectIndexed(plan: PlanNode[], relation: string) {
  const touched = plan.filter((node) => node["Relation Name"] === relation);
  expect(touched.length, `${relation} must appear in the plan`).toBeGreaterThan(0);
  for (const node of touched) {
    expect(node["Node Type"], `${relation}: ${JSON.stringify(node)}`).not.toBe("Seq Scan");
  }
  expect(
    plan.some((node) => /Index (Only )?Scan|Bitmap Index Scan/.test(node["Node Type"])),
    `${relation} must use an index`,
  ).toBe(true);
}

describe("PG18 production-shaped query plans (default planner settings, FORCE RLS)", () => {
  let db: TestDb;
  let tenantId: string;

  beforeAll(async () => {
    db = await createTestDb();
    const tenants: string[] = [];
    for (let i = 0; i < 12; i++) {
      tenants.push(
        (
          await provisionTenant(db.pool, {
            tenantKey: `plans-${i}`,
            host: "commerce",
            deployment: "test",
          })
        ).tenantId,
      );
    }
    tenantId = tenants[0]!;
    // Other tenants dominate every table, so the tenant filter is selective as in production.
    for (const id of tenants) {
      await withTenantTransaction(db.pool, id, async (client) => {
        await client.query(
          `insert into convert.experiment_exposures
             (tenant_id, experiment_key, variant_key, subject_token_hash, cart_token_hash, slot, exposed_at)
           select $1::uuid, 'exp-' || (n % 3), 'a', md5($1::text || n), md5('cart' || $1::text || n), 'top',
                  now() - (n % 40) * interval '1 hour'
           from generate_series(1, 700) n`,
          [id],
        );
        // Holdout exposures of a few variants over many rows: what the lift lookup skips through.
        await client.query(
          `insert into convert.experiment_exposures
             (tenant_id, experiment_key, variant_key, subject_token_hash, cart_token_hash, slot,
              is_holdout, exposed_at)
           select $1::uuid, 'exp-' || (n % 3), 'ctl-' || (n % 4), md5('holdout' || $1::text || n),
                  md5('hcart' || $1::text || n), 'top', true, now() - (n % 40) * interval '1 hour'
           from generate_series(1, 700) n`,
          [id],
        );
        await client.query(
          `insert into convert.copurchase_edges
             (tenant_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, confidence)
           select $1::uuid, 'src-' || (n % 70), 'tgt-' || n, 'var-' || n, n % 90, (n % 100) / 100.0
           from generate_series(1, 700) n`,
          [id],
        );
        await client.query(
          `insert into convert.events_rollup_daily (tenant_id, rollup_date, surface, slot, variant_key, impressions)
           select $1::uuid, current_date - (n % 400), 'cart', 'slot-' || (n / 400), 'v' || (n % 3), n
           from generate_series(1, 700) n`,
          [id],
        );
      });
    }
    // A production fleet has far more tenants than the fixtures above; without them the planner rightly scans.
    await db.pool.query(
      `insert into convert.tenants (tenant_key, host, deployment, display_name)
       select 'fleet-' || n, 'commerce', 'test', 'Fleet tenant ' || n from generate_series(1, 800) n`,
    );
    await db.pool.query(
      "analyze convert.experiment_exposures, convert.copurchase_edges, convert.events_rollup_daily, convert.tenants",
    );
  });

  afterAll(async () => {
    await db.drop();
  });

  it("looks up unconverted exposures by cart token through an index", async () => {
    const [{ cart }] = (
      await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query<{ cart: string }>(
          "select cart_token_hash as cart from convert.experiment_exposures limit 1",
        ),
      )
    ).rows as [{ cart: string }];
    const plan = await explain(
      db,
      tenantId,
      `select exposure_id from convert.experiment_exposures
        where tenant_id = $1 and converted_at is null
          and (order_id = $2 or ($3::text is not null and cart_token_hash = $3))`,
      [tenantId, "order-1", cart],
    );
    expectIndexed(plan, "experiment_exposures");
  });

  it("walks the distinct holdout variants of an experiment batch through the partial holdout index", async () => {
    // The refreshExperimentLiftBatch holdout lookup: one loose index scan per distinct (experiment_key, holdout variant),
    // never a scan of the experiments' exposures.
    const plan = await explain(
      db,
      tenantId,
      `with recursive holdout_exposed as (
         select t.experiment_key, first_v.variant_key
         from unnest($2::text[]) as t(experiment_key)
         cross join lateral (
           select e.variant_key
           from convert.experiment_exposures e
           where e.tenant_id = $1 and e.experiment_key = t.experiment_key and e.is_holdout
           order by e.variant_key asc
           limit 1
         ) as first_v
         union all
         select he.experiment_key, next_v.variant_key
         from holdout_exposed he
         cross join lateral (
           select e.variant_key
           from convert.experiment_exposures e
           where e.tenant_id = $1 and e.experiment_key = he.experiment_key and e.is_holdout
             and e.variant_key > he.variant_key
           order by e.variant_key asc
           limit 1
         ) as next_v
       )
       select x.key as experiment_key, v->>'variantKey' as variant_key
       from convert.experiments x
       cross join lateral jsonb_array_elements(x.variants_json) v
       where x.tenant_id = $1 and x.key = any($2::text[])
         and coalesce((v->>'isHoldout')::boolean, false)
       union
       select experiment_key, variant_key from holdout_exposed`,
      [tenantId, ["exp-0", "exp-1", "exp-2"]],
    );
    expectIndexed(plan, "experiment_exposures");
    const exposureScans = plan.filter((node) => node["Relation Name"] === "experiment_exposures");
    expect(exposureScans.length, "both loose index scans must appear").toBeGreaterThanOrEqual(2);
    for (const node of exposureScans) {
      expect(node["Index Name"], JSON.stringify(node)).toBe(
        "idx_convert_exposures_holdout_variants",
      );
    }
  });

  it("reads co-purchase top-K for a source product through an index", async () => {
    const plan = await explain(
      db,
      tenantId,
      `select target_variant_id from convert.copurchase_edges
        where tenant_id = $1 and source_product_id = $2
        order by confidence desc, cooccurrence_count desc limit 12`,
      [tenantId, "src-7"],
    );
    expectIndexed(plan, "copurchase_edges");
  });

  it("reads a 30-day rollup window through an index", async () => {
    const plan = await explain(
      db,
      tenantId,
      `select surface, slot, sum(impressions) from convert.events_rollup_daily
        where tenant_id = $1 and rollup_date >= current_date - 30
        group by surface, slot`,
      [tenantId],
    );
    expectIndexed(plan, "events_rollup_daily");
  });

  it("reads the snapshot revision by primary key", async () => {
    const plan = await explain(
      db,
      tenantId,
      "select snapshot_revision from convert.tenants where tenant_id = $1",
      [tenantId],
    );
    expectIndexed(plan, "tenants");
    expect(plan.find((node) => node["Relation Name"] === "tenants")?.["Index Name"]).toBe(
      "tenants_pkey",
    );
  });
});
