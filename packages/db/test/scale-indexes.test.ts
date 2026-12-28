import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { provisionTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

describe("PG18 scale indexes", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  it("applies 0001 through 0006 once and keeps every tenant table protected", async () => {
    expect((await migrate(db.pool)).applied).toEqual([]);
    const migrations = await db.pool.query<{ name: string }>(
      "select name from public.convert_schema_migrations order by name",
    );
    expect(migrations.rows.slice(0, 6).map(({ name }) => name.slice(0, 4))).toEqual([
      "0001",
      "0002",
      "0003",
      "0004",
      "0005",
      "0006",
    ]);

    const indexes = await db.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname='convert'",
    );
    expect(indexes.rows.map(({ indexname }) => indexname)).toEqual(
      expect.arrayContaining([
        "tenants_pkey",
        "idx_experiment_exposures_workspace_exp_cover",
        "idx_blocks_enabled_workspace_surface_slot",
        "uq_convert_promo_placements_workspace_key",
        "uq_convert_rulesets_workspace_key",
        "uq_convert_experiments_workspace_key",
      ]),
    );

    const tables = await db.pool.query<{ protected: boolean }>(
      `select bool_and(relrowsecurity and relforcerowsecurity) as protected
       from pg_class where relnamespace = 'convert'::regnamespace and relkind in ('r','p')`,
    );
    expect(tables.rows).toEqual([{ protected: true }]);
  });

  it("tracks out-of-band definition changes without modifying profile versions", async () => {
    const { tenantId } = await provisionTenant(db.pool, {
      tenantKey: "changes",
      host: "commerce",
      deployment: "test",
    });
    const revision = async (sql: string) =>
      withTenantTransaction(db.pool, tenantId, async (client) => {
        await client.query(sql, [tenantId]);
        const result = await client.query<{ snapshot_revision: string; config_version: number }>(
          "select snapshot_revision, config_version from convert.tenants where workspace_id = $1",
          [tenantId],
        );
        expect(result.rows[0]?.config_version).toBe(0);
        return result.rows[0]!.snapshot_revision;
      });
    const inserted =
      await revision(`insert into convert.rulesets (workspace_id,key,name,definition_json)
      values ($1,'rule','Rule','{}')`);
    const updated = await revision(
      "update convert.rulesets set enabled=false where workspace_id=$1",
    );
    const removed = await revision("delete from convert.rulesets where workspace_id=$1");
    expect(new Set(["0", inserted, updated, removed]).size).toBe(4);
  });

  it("can aggregate a single experiment window with an index-only scan as convert_app", async () => {
    const { tenantId } = await provisionTenant(db.pool, {
      tenantKey: "scale",
      host: "commerce",
      deployment: "test",
    });
    await withTenantTransaction(db.pool, tenantId, async (client) => {
      await client.query(
        `with experiment as (
           insert into convert.experiments (workspace_id,key,name,surface,slot,status,variants_json)
           select $1, 'cart-'||i,'Cart','cart','top','running','[]' from generate_series(1,10) i
           returning experiment_id,key
         )
         insert into convert.experiment_exposures
          (workspace_id,experiment_id,experiment_key,variant_key,subject_token_hash,slot,exposed_at)
         select $1, experiment_id, key, 'a', md5(n::text), 'top', now() - (n%150)*interval '1 day'
         from experiment cross join generate_series(1,1000) n`,
        [tenantId],
      );
    });
    await db.pool.query("vacuum analyze convert.experiment_exposures");
    await withTenantTransaction(db.pool, tenantId, async (client) => {
      // Check eligibility independently of the bitmap plan preferred for small fixtures.
      await client.query("set local enable_bitmapscan = off; set local enable_seqscan = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(
        `explain (costs off)
         select experiment_key, variant_key, currency_code, count(*), count(converted_at),
                sum(attributed_revenue_cents) filter (where converted_at is not null)
         from convert.experiment_exposures
         where workspace_id = $1
           and experiment_id = (select experiment_id from convert.experiments where workspace_id=$1 and key='cart-1')
           and exposed_at >= now() - make_interval(days => $2)
         group by experiment_key, variant_key, currency_code`,
        [tenantId, 30],
      );
      expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
        "Index Only Scan using idx_experiment_exposures_workspace_exp_cover",
      );
    });
  });
});
