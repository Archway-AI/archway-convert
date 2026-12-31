import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { migrate, provisionTenant, withTenantTransaction } from "../src/index.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";
import { seedLegacyTenant, withLegacyTenantTransaction } from "./support/legacy-tenant.ts";
import { migrationPrefix } from "./support/migration-prefix.ts";

async function tenant(db: { pool: pg.Pool }, shopId: string) {
  return provisionTenant(db.pool, {
    tenantKey: `shop:shopify:shopify:${shopId}`,
    host: "shopify",
    deployment: "shopify",
    shopId,
  });
}

describe("PG18 migration 0008 (tenant order counters and scale indexes)", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  it("protects tenant_order_counters with FORCE RLS, a strict policy and least-privilege grants", async () => {
    const rls = await db.pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relrowsecurity, relforcerowsecurity from pg_class where oid = 'convert.tenant_order_counters'::regclass",
    );
    expect(rls.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    const policy = await db.pool.query<{ qual: string; with_check: string }>(
      "select qual, with_check from pg_policies where schemaname = 'convert' and tablename = 'tenant_order_counters'",
    );
    expect(policy.rows).toHaveLength(1);
    expect(policy.rows[0]?.qual).toContain("archway_tenant_id()");
    expect(policy.rows[0]?.with_check).toContain("archway_tenant_id()");

    for (const [privilege, expected] of [
      ["SELECT", true],
      ["INSERT", true],
      ["UPDATE", true],
      ["DELETE", true],
      ["TRUNCATE", false],
      ["REFERENCES", false],
      ["TRIGGER", false],
    ] as const) {
      const granted = await db.pool.query<{ ok: boolean }>(
        "select has_table_privilege('convert_app', 'convert.tenant_order_counters', $1) as ok",
        [privilege],
      );
      expect(granted.rows, privilege).toEqual([{ ok: expected }]);
    }
  });

  it("isolates counters per tenant and refuses a cross-tenant write", async () => {
    const a = await tenant(db, "8001");
    const b = await tenant(db, "8002");
    await withTenantTransaction(db.pool, a.tenantId, (client) =>
      client.query(
        "insert into convert.tenant_order_counters (workspace_id, order_count) values ($1, 7)",
        [a.tenantId],
      ),
    );
    const seenByB = await withTenantTransaction(db.pool, b.tenantId, (client) =>
      client.query("select * from convert.tenant_order_counters"),
    );
    expect(seenByB.rows).toEqual([]);
    await expect(
      withTenantTransaction(db.pool, b.tenantId, (client) =>
        client.query("insert into convert.tenant_order_counters (workspace_id) values ($1)", [
          a.tenantId,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenantTransaction(db.pool, a.tenantId, (client) =>
        client.query("update convert.tenant_order_counters set order_count = -1"),
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("creates the partial and covering indexes", async () => {
    const res = await db.pool.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes where schemaname = 'convert'
       and indexname in ('idx_convert_exposures_workspace_unconverted_cart_only', 'idx_experiment_exposures_workspace_exp_cover')
       order by indexname`,
    );
    const byName = new Map(res.rows.map((row) => [row.indexname, row.indexdef]));
    const cart = byName.get("idx_convert_exposures_workspace_unconverted_cart_only") ?? "";
    expect(cart).toMatch(/\(workspace_id, cart_token_hash\) WHERE/);
    expect(cart).toContain("WHERE ((converted_at IS NULL) AND (cart_token_hash IS NOT NULL))");
    const cover = byName.get("idx_experiment_exposures_workspace_exp_cover") ?? "";
    expect(cover).toContain("attributed_currency_code");
    expect(cover).toContain("monetary_unit_verified");
  });

  it("backfills counters for existing tenants (including one with no orders) through the real runner", async () => {
    const adminUrl = inject("pgAdminUrl");
    const name = `t_upg_${Math.random().toString(16).slice(2, 10)}`;
    const admin = new pg.Client({ connectionString: adminUrl });
    // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
    admin.on("error", () => {});
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    const pool = new TestPool({ connectionString: url.toString(), max: 2 });
    const legacyDir = mkdtempSync(join(tmpdir(), "convert-mig-0007-"));
    const cutover = migrationPrefix(26);
    try {
      const source = new URL("../migrations/", import.meta.url);
      for (const file of readdirSync(source).filter((f) => f < "0008")) {
        copyFileSync(new URL(file, source), join(legacyDir, file));
      }
      expect((await migrate(pool, legacyDir)).applied.at(-1)?.startsWith("0007")).toBe(true);

      const historicalTenant = (shopId: string) =>
        seedLegacyTenant(pool, {
          tenantKey: `shop:shopify:shopify:${shopId}`,
          host: "shopify",
          deployment: "shopify",
          shopId,
        });
      const busy = await historicalTenant("8100");
      const idle = await historicalTenant("8101");
      await withLegacyTenantTransaction(pool, busy.tenantId, async (client) => {
        await client.query(
          `insert into convert.order_receipts (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
           select $1, 'o' || g, '[]', 100, 'USD', now() from generate_series(1, 10000) g`,
          [busy.tenantId],
        );
        await client.query(
          `insert into convert.experiment_exposures
             (tenant_id, experiment_key, variant_key, subject_token_hash, slot, currency_code,
              converted_at, attributed_revenue_cents, exposed_at)
           values ($1, 'exp_legacy', 'ctrl', 'sub_legacy', 'top', 'USD', '2026-12-10T12:00:00Z', 1999, '2026-12-10T11:00:00Z')`,
          [busy.tenantId],
        );
      });

      expect((await migrate(pool, cutover.directory)).applied).toEqual(cutover.files.slice(7));
      await pool.query(
        "create unique index concurrently tenants_workspace_id_pkey_idx on convert.tenants (workspace_id)",
      );
      expect((await migrate(pool)).applied).toEqual([
        "0027_contract_drop_tenant_id.sql",
        "0028_retire_legacy_guc_reader.sql",
      ]);
      const rollups = await withTenantTransaction(pool, busy.tenantId, (client) =>
        client.query<{
          experiment_key: string;
          variant_key: string;
          exposures: string;
          orders: string;
          revenue_cents: string;
        }>(
          `select experiment_key, variant_key, exposures::text, orders::text, revenue_cents::text
             from convert.experiment_exposures_rollup_daily`,
        ),
      );
      expect(rollups.rows).toEqual([
        {
          experiment_key: "exp_legacy",
          variant_key: "ctrl",
          exposures: "1",
          orders: "1",
          revenue_cents: "1999",
        },
      ]);
      const counters = await pool.query<{
        workspace_id: string;
        order_count: string;
        next_copurchase_refresh_at_order: string;
      }>(
        "select workspace_id, order_count::text, next_copurchase_refresh_at_order::text from convert.tenant_order_counters",
      );
      const byTenant = new Map(counters.rows.map((row) => [row.workspace_id, row]));
      // The test connects as superuser, so the backfill proves SET LOCAL row_security = off still saw every tenant.
      expect(byTenant.get(busy.tenantId)).toMatchObject({
        order_count: "10000",
        next_copurchase_refresh_at_order: "10100",
      });
      expect(byTenant.get(idle.tenantId)).toMatchObject({
        order_count: "0",
        next_copurchase_refresh_at_order: "100",
      });
      const revisions = await pool.query<{ workspace_id: string; snapshot_revision: string }>(
        "select workspace_id::text, snapshot_revision::text from convert.tenants",
      );
      const revByTenant = new Map(
        revisions.rows.map((row) => [row.workspace_id, BigInt(row.snapshot_revision)]),
      );
      expect((revByTenant.get(busy.tenantId) ?? 0n) > 0n).toBe(true);
      expect((revByTenant.get(idle.tenantId) ?? 0n) > 0n).toBe(true);
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
      cutover.clean();
      await pool.end();
      const cleanup = new pg.Client({ connectionString: adminUrl });
      // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
      cleanup.on("error", () => {});
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${name} with (force)`);
      await cleanup.end();
    }
  });
});
