import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  migrate,
  provisionTenant,
  resolveActiveShopifyTenant,
  withTenantTransaction,
} from "../src/index.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";

const shop = () => `shop-${randomUUID().slice(0, 8)}.myshopify.com`;

const HARDENED_FUNCTIONS = {
  "convert.resolve_active_shopify_tenant(text)": "search_path=pg_catalog, convert, pg_temp",
  "convert.redact_tenant_order_receipts(uuid)": "search_path=pg_catalog, convert, pg_temp",
  "convert.current_tenant_id()": "search_path=pg_catalog, pg_temp",
  "convert.mark_snapshot_changed()": "search_path=pg_catalog, pg_temp",
  "convert.notify_snapshot_changed()": "search_path=pg_catalog, pg_temp",
  "convert.sync_experiment_exposures_rollup_ins()": "search_path=pg_catalog, pg_temp",
  "convert.sync_experiment_exposures_rollup_upd()": "search_path=pg_catalog, pg_temp",
  "convert.sync_experiment_exposures_rollup_del()": "search_path=pg_catalog, pg_temp",
} as const;

describe("security wave S1 (migration 0013)", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  const tenant = async () =>
    (
      await provisionTenant(db.pool, {
        tenantKey: `shop:shopify:shopify:${randomUUID()}`,
        host: "shopify",
        deployment: "shopify",
      })
    ).tenantId;

  const connect = (tenantId: string, shopDomain: string, deployment = "shopify") =>
    withTenantTransaction(db.pool, tenantId, (client) =>
      client.query(
        `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
         values ($1, 'shopify', $2, $3, '2026-10', 'active')`,
        [tenantId, deployment, shopDomain],
      ),
    );

  /** Runs `body` in a rolled-back transaction on one connection. */
  async function inTx<T>(body: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await db.pool.connect();
    try {
      await client.query("begin");
      return await body(client);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  }

  describe("C-2: one active Shopify tenant per shop domain", () => {
    it("rejects a second active Shopify tenant claiming a victim's shop in any case or padding", async () => {
      const domain = shop();
      const victim = await tenant();
      await connect(victim, domain);
      for (const claim of [domain, domain.toUpperCase(), ` ${domain}\t`]) {
        const attacker = await tenant();
        await expect(connect(attacker, claim)).rejects.toMatchObject({
          code: "23505",
          constraint: "uq_convert_host_connections_shopify_active_shop",
        });
      }
      expect(await resolveActiveShopifyTenant(db.pool, domain)).toBe(victim);
    });

    it("replaces the non-unique lookup index with the unique partial index", async () => {
      const res = await db.pool.query<{ indexname: string; indexdef: string }>(
        `select indexname, indexdef from pg_indexes
          where schemaname = 'convert' and tablename = 'host_connections'
            and indexname like '%shopify_active_shop'`,
      );
      expect(res.rows.map((r) => r.indexname)).toEqual([
        "uq_convert_host_connections_shopify_active_shop",
      ]);
      expect(res.rows[0]!.indexdef).toMatch(/^CREATE UNIQUE INDEX/);
      expect(res.rows[0]!.indexdef).toMatch(/lower\(btrim\(shop_domain/);
      expect(res.rows[0]!.indexdef).toMatch(/WHERE .*host = 'shopify'.*status = 'active'/);
    });
  });

  describe("C-3: SECURITY DEFINER and helper functions resist pg_temp shadowing", () => {
    it("pins pg_temp last in every hardened function's search_path", async () => {
      for (const [fn, searchPath] of Object.entries(HARDENED_FUNCTIONS)) {
        const res = await db.pool.query<{ proconfig: string[] }>(
          "select proconfig from pg_proc where oid = $1::regprocedure",
          [fn],
        );
        expect(res.rows[0]!.proconfig, fn).toContain(searchPath);
      }
    });

    it("never runs a pg_temp domain check from inside the hardened functions", async () => {
      const domain = shop();
      const victim = await tenant();
      await connect(victim, domain);
      const uninstalled = await tenant();
      await withTenantTransaction(db.pool, uninstalled, (client) =>
        client.query("update convert.tenants set status = 'uninstalled' where workspace_id = $1", [
          uninstalled,
        ]),
      );
      await inTx(async (client) => {
        // A session that still holds TEMP plants shadow types whose CHECK would run attacker code.
        await client.query(
          `create function public.s1_canary(anyelement) returns boolean
             language plpgsql as $$ begin raise exception 'pg_temp canary fired'; end $$`,
        );
        // `integer` and `bigint` are grammar keywords for pg_catalog.int4/int8, so these four names are the surface.
        for (const type of ["text", "uuid", "int4", "int8"]) {
          await client.query(
            `create domain pg_temp.${type} as pg_catalog.${type} check (public.s1_canary(value))`,
          );
        }
        const resolved = await client.query<{ t: string | null }>(
          "select convert.resolve_active_shopify_tenant($1) as t",
          [domain],
        );
        expect(resolved.rows[0]!.t).toBe(victim);

        await client.query("select set_config('app.current_tenant_id', $1, true)", [uninstalled]);
        const current = await client.query<{ t: string }>(
          "select convert.current_tenant_id() as t",
        );
        expect(current.rows[0]!.t).toBe(uninstalled);
        const redacted = await client.query<{ n: number }>(
          "select convert.redact_tenant_order_receipts($1) as n",
          [uninstalled],
        );
        expect(redacted.rows[0]!.n).toBe(0);
        // The snapshot trigger fires on any block write.
        await client.query(
          `insert into convert.rulesets (workspace_id, key, name, version, enabled, definition_json)
           values ($1, 'rs_s1', 'S1', 1, true, '{}')`,
          [uninstalled],
        );
      });
    });
  });

  describe("H-9: convert_app cannot erase tenants or their append-only audit trail", () => {
    it("denies DELETE on convert.tenants to convert_app", async () => {
      const victim = await tenant();
      await expect(
        withTenantTransaction(db.pool, victim, (client) =>
          client.query("delete from convert.tenants where workspace_id = $1", [victim]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      const privileges = await db.pool.query<{ del: boolean }>(
        "select has_table_privilege('convert_app', 'convert.tenants', 'DELETE') as del",
      );
      expect(privileges.rows[0]!.del).toBe(false);
    });

    it("restricts tenant deletion while config or GDPR audit rows exist", async () => {
      for (const insert of [
        `insert into convert.config_audit_log (workspace_id, from_version, to_version, profile_digest, actor, summary_json)
         values ($1, 0, 1, 'sha256:x', 'seed', '{}')`,
        `insert into convert.gdpr_redaction_audit (workspace_id, deleted_receipt_count) values ($1, 0)`,
      ]) {
        const victim = await tenant();
        await db.pool.query(insert, [victim]);
        await expect(
          db.pool.query("delete from convert.tenants where workspace_id = $1", [victim]),
          // ON DELETE RESTRICT reports restrict_violation (23001); NO ACTION would report 23503.
        ).rejects.toMatchObject({ code: "23001" });
      }
      // Without audit rows the owner can still remove a tenant.
      const bare = await tenant();
      await db.pool.query("delete from convert.tenants where workspace_id = $1", [bare]);
    });
  });
});

describe("security wave S1 on a freshly migrated database", () => {
  let pool: pg.Pool;
  let admin: pg.Client;
  const name = `s1_${randomBytes(6).toString("hex")}`;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: inject("pgAdminUrl") });
    // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
    admin.on("error", () => {});
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(inject("pgAdminUrl"));
    url.pathname = `/${name}`;
    pool = new TestPool({ connectionString: url.toString(), max: 2 });
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  it("C-3: revokes TEMP on the database, so convert_app cannot create pg_temp objects", async () => {
    // A fresh role holds only what PUBLIC holds.
    const probe = `${name}_probe`;
    await pool.query(`create role ${probe} nologin`);
    const res = await pool.query<{ app: boolean; pub: boolean }>(
      `select has_database_privilege('convert_app', current_database(), 'TEMP') as app,
              has_database_privilege($1, current_database(), 'TEMP') as pub`,
      [probe],
    );
    await pool.query(`drop role ${probe}`);
    expect(res.rows[0]).toEqual({ app: false, pub: false });
    const client = await pool.connect();
    try {
      for (const sql of [
        "create temp table s1_probe (x int)",
        "create domain pg_temp.text as pg_catalog.text",
      ]) {
        await client.query("begin; set local role convert_app");
        await expect(client.query(sql)).rejects.toMatchObject({ code: "42501" });
        await client.query("rollback");
      }
    } finally {
      client.release();
    }
  });
});
