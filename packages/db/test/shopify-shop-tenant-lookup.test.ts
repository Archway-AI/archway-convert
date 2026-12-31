import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  provisionTenant,
  resolveActiveShopifyTenant,
  withTenantTransaction,
} from "../src/index.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

const FUNCTION = "convert.resolve_active_shopify_tenant(text)";
const MIGRATION = new URL("../migrations/0012_shopify_shop_tenant_lookup.sql", import.meta.url);
const shop = () => `shop-${randomUUID().slice(0, 8)}.myshopify.com`;

describe("resolveActiveShopifyTenant (migration 0012)", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  async function tenant(
    host: "shopify" | "commerce" = "shopify",
    deployment: string = host,
    status: "active" | "paused" | "uninstalled" = "active",
  ): Promise<string> {
    const { tenantId } = await provisionTenant(db.pool, {
      tenantKey: `shop:${host}:${deployment}:${randomUUID()}`,
      host,
      deployment,
    });
    if (status !== "active") {
      await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query("update convert.tenants set status = $2 where workspace_id = $1", [
          tenantId,
          status,
        ]),
      );
    }
    return tenantId;
  }

  async function connect(
    tenantId: string,
    shopDomain: string,
    {
      host = "shopify",
      deployment = host,
      status = "active",
    }: { host?: string; deployment?: string; status?: string } = {},
  ): Promise<void> {
    await withTenantTransaction(db.pool, tenantId, (client) =>
      client.query(
        `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
         values ($1, $2, $3, $4, '2026-10', $5)`,
        [tenantId, host, deployment, shopDomain, status],
      ),
    );
  }

  it("resolves the one active Shopify tenant for a shop, in any case, as a lowercase UUID", async () => {
    const domain = shop();
    const tenantId = await tenant();
    await connect(tenantId, domain.replace("shop-", "Shop-"));
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBe(tenantId.toLowerCase());
    expect(await resolveActiveShopifyTenant(db.pool, domain.toUpperCase())).toBe(tenantId);
    expect(await resolveActiveShopifyTenant(db.pool, `  ${domain}\t`)).toBe(tenantId);
  });

  it("returns null for an unknown shop, and for empty or whitespace input without a query", async () => {
    expect(await resolveActiveShopifyTenant(db.pool, shop())).toBeNull();
    const noPool = {
      connect: () => Promise.reject(new Error("must not query")),
      query: () => Promise.reject(new Error("must not query")),
    } as unknown as pg.Pool;
    expect(await resolveActiveShopifyTenant(noPool, "")).toBeNull();
    expect(await resolveActiveShopifyTenant(noPool, "   \t ")).toBeNull();
    // The SQL function fails closed on its own too.
    const direct = await db.pool.query<{ a: string | null; b: string | null; c: string | null }>(
      `select convert.resolve_active_shopify_tenant('') as a,
              convert.resolve_active_shopify_tenant('   ') as b,
              convert.resolve_active_shopify_tenant(null) as c`,
    );
    expect(direct.rows[0]).toEqual({ a: null, b: null, c: null });
  });

  it("trims ASCII whitespace in SQL as JavaScript trim() does", async () => {
    const domain = shop();
    const tenantId = await tenant();
    await connect(tenantId, domain);
    const res = await db.pool.query<{ blank: string | null; padded: string | null }>(
      `select convert.resolve_active_shopify_tenant(E'\\t\\n\\r \\f\\x0B') as blank,
              convert.resolve_active_shopify_tenant(E'\\t\\n ' || $1 || E' \\r\\n\\t') as padded`,
      [domain],
    );
    expect(res.rows[0]).toEqual({ blank: null, padded: tenantId });
    // Only whitespace is trimmed: a shop whose name starts or ends in "v" still resolves.
    const vDomain = `v${shop()}`.replace(".myshopify.com", "v.myshopify.com");
    const vTenant = await tenant();
    await connect(vTenant, vDomain);
    expect(await resolveActiveShopifyTenant(db.pool, vDomain)).toBe(vTenant);
    const direct = await db.pool.query<{ t: string | null }>(
      "select convert.resolve_active_shopify_tenant($1) as t",
      [`\v${vDomain}\v`],
    );
    expect(direct.rows[0]?.t).toBe(vTenant);
  });

  it.each(["paused", "uninstalled"] as const)("returns null for a %s tenant", async (status) => {
    const domain = shop();
    await connect(await tenant("shopify", "shopify", status), domain);
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBeNull();
  });

  it.each(["pending", "disconnected"])("returns null for a %s connection", async (status) => {
    const domain = shop();
    await connect(await tenant(), domain, { status });
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBeNull();
  });

  it("returns null for a commerce tenant connection with the same shop domain", async () => {
    const domain = shop();
    await connect(await tenant("commerce"), domain, { host: "commerce" });
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBeNull();
  });

  it("returns null for a connection whose deployment does not match its tenant", async () => {
    const domain = shop();
    await connect(await tenant("shopify", "shopify"), domain, { deployment: "shopify-other" });
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBeNull();
  });

  it("refuses a second active Shopify tenant claiming the same shop, so the first keeps resolving", async () => {
    const domain = shop();
    const first = await tenant("shopify", "shopify");
    await connect(first, domain);
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBe(first);
    await expect(
      connect(await tenant("shopify", "shopify-eu"), domain.toUpperCase(), {
        deployment: "shopify-eu",
      }),
    ).rejects.toMatchObject({ code: "23505" });
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBe(first);
  });

  it("validates options and refuses switchRole=false on a superuser connection", async () => {
    await expect(
      resolveActiveShopifyTenant(db.pool, shop(), { statementTimeoutMs: 0 }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      resolveActiveShopifyTenant(db.pool, shop(), { switchRole: false }),
    ).rejects.toThrow(/SUPERUSER or BYPASSRLS/);
  });

  it("grants EXECUTE to convert_shop_lookup only, as a STABLE SECURITY DEFINER with a pinned search_path", async () => {
    const fn = await db.pool.query<{
      prosecdef: boolean;
      provolatile: string;
      proconfig: string[] | null;
    }>(`select prosecdef, provolatile, proconfig from pg_proc where oid = $1::regprocedure`, [
      FUNCTION,
    ]);
    expect(fn.rows[0]).toEqual({
      prosecdef: true,
      provolatile: "s",
      proconfig: ["search_path=pg_catalog, convert, pg_temp", "row_security=off"],
    });
    const acl = await db.pool.query<{ grantee: string; privilege_type: string }>(
      `select case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end as grantee,
              a.privilege_type
         from pg_proc p, aclexplode(p.proacl) a
        where p.oid = $1::regprocedure`,
      [FUNCTION],
    );
    const grantees = acl.rows.filter((r) => r.privilege_type === "EXECUTE").map((r) => r.grantee);
    expect(grantees).toContain("convert_shop_lookup");
    expect(grantees).not.toContain("convert_app");
    expect(grantees).not.toContain("PUBLIC");
    const privileges = await db.pool.query<{ app: boolean; lookup: boolean }>(
      `select has_function_privilege('convert_app', $1, 'EXECUTE') as app,
              has_function_privilege('convert_shop_lookup', $1, 'EXECUTE') as lookup`,
      [FUNCTION],
    );
    expect(privileges.rows[0]).toEqual({ app: false, lookup: true });
  });

  it("leaves convert_app unable to read tenants, connections or the lookup without a tenant scope", async () => {
    const domain = shop();
    await connect(await tenant(), domain);
    const client = await db.pool.connect();
    try {
      await client.query("begin read only; set local role convert_app");
      const tenants = await client.query("select workspace_id from convert.tenants");
      const connections = await client.query("select workspace_id from convert.host_connections");
      expect(tenants.rowCount).toBe(0);
      expect(connections.rowCount).toBe(0);
      await expect(
        client.query("select convert.resolve_active_shopify_tenant($1) as workspace_id", [domain]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("answers one shop only to convert_shop_lookup, which reads no table directly", async () => {
    const domain = shop();
    const owner = await tenant();
    await connect(owner, domain);
    const client = await db.pool.connect();
    try {
      await client.query("begin read only; set local role convert_shop_lookup");
      for (const table of ["convert.tenants", "convert.host_connections"]) {
        await client.query("savepoint probe");
        await expect(client.query(`select 1 from ${table}`)).rejects.toMatchObject({
          code: "42501",
        });
        await client.query("rollback to savepoint probe");
      }
      const resolved = await client.query<{ workspace_id: string | null }>(
        "select convert.resolve_active_shopify_tenant($1) as workspace_id",
        [domain],
      );
      expect(resolved.rows[0]?.workspace_id).toBe(owner);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("fails loudly, not with NULL, when the function owner is subject to RLS", async () => {
    const domain = shop();
    await connect(await tenant(), domain);
    const client = await db.pool.connect();
    try {
      await client.query("begin");
      await client.query("create role convert_restricted_owner nologin nosuperuser nobypassrls");
      await client.query("grant usage on schema convert to convert_restricted_owner");
      await client.query(
        "grant select on convert.tenants, convert.host_connections to convert_restricted_owner",
      );
      await client.query(`alter function ${FUNCTION} owner to convert_restricted_owner`);
      await expect(
        client.query("select convert.resolve_active_shopify_tenant($1)", [domain]),
      ).rejects.toMatchObject({
        code: "42501",
        message: expect.stringMatching(/row-level security/),
      });
    } finally {
      await client.query("rollback");
      client.release();
    }
    expect(await resolveActiveShopifyTenant(db.pool, domain)).not.toBeNull();
  });

  it("refuses to apply the migration as a role without SUPERUSER or BYPASSRLS", async () => {
    const sql = await readFile(MIGRATION, "utf8");
    const guard = /DO \$\$[\s\S]*?\$\$;/.exec(sql)?.[0];
    expect(guard).toMatch(/rolsuper/);
    expect(guard).toMatch(/rolbypassrls/);
    const client = await db.pool.connect();
    try {
      await client.query("begin");
      await client.query(guard!); // The superuser test role passes.
      await client.query("set local role convert_app");
      await expect(client.query(guard!)).rejects.toMatchObject({
        code: "42501",
        message: expect.stringMatching(/SUPERUSER or BYPASSRLS/),
      });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("indexes active Shopify shop domains with the unique partial expression index from 0013", async () => {
    const res = await db.pool.query<{ indexdef: string }>(
      `select indexdef from pg_indexes
        where schemaname = 'convert' and indexname = 'uq_convert_host_connections_shopify_active_shop'`,
    );
    expect(res.rows[0]?.indexdef).toMatch(/^CREATE UNIQUE INDEX .*\(lower\(btrim\(shop_domain/);
    expect(res.rows[0]?.indexdef).toMatch(/WHERE/);
  });
});
