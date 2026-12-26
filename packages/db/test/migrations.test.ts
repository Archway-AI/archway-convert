import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { migrate, MigrationChecksumError } from "../src/migrate.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

const EXPECTED_TABLES = [
  "blocks",
  "config_apply_receipts",
  "config_audit_log",
  "copurchase_edges",
  "copurchase_product_counts",
  "copurchase_variant_counts",
  "events_rollup_daily",
  "experiment_exposures",
  "experiment_exposures_rollup_daily",
  "experiment_profit_policies",
  "experiments",
  "gdpr_redaction_audit",
  "host_connections",
  "host_delivery_claims",
  "hosted_survey_submissions",
  "installed_app_extensions",
  "landing_pages",
  "order_profit",
  "order_receipts",
  "post_purchase_changeset_ledger",
  "post_purchase_funnel_state",
  "promo_placements",
  "quizzes",
  "redacted_orders",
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

  it("records a SHA-256 for every migration, backfills legacy rows and rejects drift", async () => {
    const dir = new URL("../migrations/", import.meta.url);
    const rows = await db.pool.query<{ name: string; checksum: string | null }>(
      "select name, checksum from public.convert_schema_migrations order by name",
    );
    expect(rows.rows.length).toBe(readdirSync(dir).filter((f) => f.endsWith(".sql")).length);
    for (const row of rows.rows) {
      expect(row.checksum).toBe(
        createHash("sha256")
          .update(readFileSync(new URL(row.name, dir), "utf8"), "utf8")
          .digest("hex"),
      );
    }

    // A pre-checksum database is pinned on the next run.
    await db.pool.query("update public.convert_schema_migrations set checksum = null");
    expect((await migrate(db.pool)).applied).toEqual([]);
    const pinned = await db.pool.query(
      "select 1 from public.convert_schema_migrations where checksum is null",
    );
    expect(pinned.rowCount).toBe(0);

    // An applied file edited afterwards fails the run.
    const copy = mkdtempSync(join(tmpdir(), "convert-migrations-"));
    for (const name of readdirSync(dir)) copyFileSync(new URL(name, dir), join(copy, name));
    const first = join(copy, "0001_init.sql");
    writeFileSync(first, `${readFileSync(first, "utf8")}\n-- tampered\n`);
    await expect(migrate(db.pool, copy)).rejects.toBeInstanceOf(MigrationChecksumError);

    // An applied migration whose file was deleted fails the run instead of silently diverging.
    const last = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .toSorted()
      .at(-1)!;
    const pruned = mkdtempSync(join(tmpdir(), "convert-migrations-"));
    for (const name of readdirSync(dir)) {
      if (name !== last) copyFileSync(new URL(name, dir), join(pruned, name));
    }
    await expect(migrate(db.pool, pruned)).rejects.toMatchObject({
      name: "MigrationChecksumError",
      migration: last,
      message: `Missing applied migration file: ${last}`,
    });
  });
});
