import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

const EXPECTED_TABLES = [
  "blocks",
  "config_audit_log",
  "copurchase_edges",
  "copurchase_product_counts",
  "copurchase_variant_counts",
  "events_rollup_daily",
  "experiment_exposures",
  "experiments",
  "host_connections",
  "landing_pages",
  "order_receipts",
  "promo_placements",
  "rulesets",
  "survey_impressions",
  "survey_questions",
  "survey_responses",
  "tenant_order_counters",
  "tenants",
] as const;

describe("PostgreSQL 18 migrations & RLS enforcement", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  it("runs on PostgreSQL 18+ with native uuidv7()", async () => {
    const versionRes = await db.pool.query<{ server_version_num: string }>(
      "show server_version_num",
    );
    expect(Number(versionRes.rows[0]?.server_version_num)).toBeGreaterThanOrEqual(180000);

    const uuidRes = await db.pool.query<{ id: string }>("select uuidv7()::text as id");
    expect(uuidRes.rows[0]?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("is idempotent when migrate() is re-executed", async () => {
    const secondRun = await migrate(db.pool);
    expect(secondRun.applied).toEqual([]);
  });

  it("creates every expected table in the convert schema with ENABLE and FORCE ROW LEVEL SECURITY", async () => {
    const res = await db.pool.query<{
      table_name: string;
      rls_enabled: boolean;
      rls_forced: boolean;
    }>(`
      select
        c.relname as table_name,
        c.relrowsecurity as rls_enabled,
        c.relforcerowsecurity as rls_forced
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'convert'
        and c.relkind = 'r'
      order by c.relname asc
    `);

    expect(res.rows.map((row) => row.table_name)).toEqual([...EXPECTED_TABLES]);
    for (const row of res.rows) {
      expect(row.rls_enabled, `${row.table_name} must enable RLS`).toBe(true);
      expect(row.rls_forced, `${row.table_name} must FORCE RLS`).toBe(true);
    }
  });

  it("provisions non-superuser NOBYPASSRLS role convert_app", async () => {
    const res = await db.pool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(`
      select rolname, rolsuper, rolbypassrls
      from pg_roles
      where rolname = 'convert_app'
    `);
    expect(res.rows).toEqual([
      {
        rolname: "convert_app",
        rolsuper: false,
        rolbypassrls: false,
      },
    ]);
  });
});
