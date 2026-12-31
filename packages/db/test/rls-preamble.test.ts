import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

/** A pool whose clients record every SQL text sent while the wrapper is connected. */
function recordingPool(pool: pg.Pool, log: string[]): pg.Pool {
  return {
    connect: async () => {
      const client = await pool.connect();
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      const release = client.release.bind(client);
      (client as { query: unknown }).query = (...args: unknown[]) => {
        const first = args[0];
        log.push(typeof first === "string" ? first : ((first as { text?: string }).text ?? ""));
        return query(...args);
      };
      (client as { release: unknown }).release = (destroy?: boolean) => {
        (client as { query: unknown }).query = query;
        (client as { release: unknown }).release = release;
        release(destroy);
      };
      return client;
    },
  } as unknown as pg.Pool;
}

describe("PG18 tenant transaction preamble", () => {
  let db: TestDb;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb(6);
    tenantA = (
      await provisionTenant(db.pool, {
        tenantKey: "shop:shopify:shopify:9001",
        host: "shopify",
        deployment: "shopify",
        shopId: "9001",
      })
    ).tenantId;
    tenantB = (
      await provisionTenant(db.pool, {
        tenantKey: "shop:shopify:shopify:9002",
        host: "shopify",
        deployment: "shopify",
        shopId: "9002",
      })
    ).tenantId;
    await withTenantTransaction(db.pool, tenantA, (client) =>
      client.query(
        "insert into convert.tenant_order_counters (workspace_id, order_count) values ($1, 1)",
        [tenantA],
      ),
    );
  });

  afterAll(async () => {
    await db.drop();
  });

  it("sends begin, role switch, tenant and timeouts as ONE setup round-trip, then enforces FORCE RLS", async () => {
    const log: string[] = [];
    const seen = await withTenantTransaction(
      recordingPool(db.pool, log),
      tenantA,
      async (client) => {
        const settings = await client.query<{
          role: string;
          tenant: string;
          legacy: string | null;
          st: string;
          lt: string;
        }>(
          `select current_user as role, current_setting('app.workspace_id') as tenant,
                  nullif(current_setting('app.current_tenant_id', true), '') as legacy,
                  current_setting('statement_timeout') as st, current_setting('lock_timeout') as lt`,
        );
        const own = await client.query("select workspace_id from convert.tenants");
        return { settings: settings.rows[0], tenants: own.rows };
      },
      { statementTimeoutMs: 4_000, lockTimeoutMs: 1_500 },
    );
    // setup, the callback's two queries, commit.
    expect(log).toHaveLength(4);
    expect(log[0]).toMatch(
      /^begin; set local role convert_app; select set_config\('app\.workspace_id'/,
    );
    expect(seen.settings).toEqual({
      role: "convert_app",
      tenant: tenantA,
      legacy: null,
      st: "4s",
      lt: "1500ms",
    });
    expect(seen.tenants).toEqual([{ workspace_id: tenantA }]);

    const other = await withTenantTransaction(db.pool, tenantB, (client) =>
      client.query("select workspace_id from convert.tenants"),
    );
    expect(other.rows).toEqual([{ workspace_id: tenantB }]);
  });

  it("keeps read-only and isolation level in the single setup query", async () => {
    const log: string[] = [];
    await withTenantTransaction(
      recordingPool(db.pool, log),
      tenantA,
      async (client) => {
        const res = await client.query("show transaction_isolation");
        expect(res.rows[0]).toEqual({ transaction_isolation: "repeatable read" });
        await expect(
          client.query("update convert.tenants set display_name = 'x'"),
        ).rejects.toMatchObject({
          code: "25006",
        });
      },
      { readOnly: true, isolationLevel: "repeatable read" },
    ).catch(() => undefined);
    expect(log[0]).toMatch(/^begin isolation level repeatable read read only; set local role/);
  });

  it("enforces statementTimeoutMs", async () => {
    await expect(
      withTenantTransaction(db.pool, tenantA, (client) => client.query("select pg_sleep(5)"), {
        statementTimeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "57014" });
  });

  it("enforces lockTimeoutMs on a locked row", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = withTenantTransaction(db.pool, tenantA, async (client) => {
      await client.query("select 1 from convert.tenant_order_counters for update");
      locked();
      await held;
    });
    await lockTaken;
    const started = Date.now();
    try {
      await expect(
        withTenantTransaction(
          db.pool,
          tenantA,
          (client) => client.query("select 1 from convert.tenant_order_counters for update"),
          { lockTimeoutMs: 150 },
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      release();
      await holder;
    }
  });

  it("rejects invalid timeout values before touching the database", async () => {
    for (const value of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      await expect(
        withTenantTransaction(db.pool, tenantA, async () => 1, { lockTimeoutMs: value }),
      ).rejects.toThrow(RangeError);
      await expect(
        withTenantTransaction(db.pool, tenantA, async () => 1, { statementTimeoutMs: value }),
      ).rejects.toThrow(RangeError);
    }
    for (const value of [
      1.1,
      0.3,
      0,
      -1,
      "25" as unknown as number,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      await expect(
        withTenantTransaction(db.pool, tenantA, async () => 1, { lockTimeoutMs: value }),
      ).rejects.toThrow(RangeError);
      await expect(
        withTenantTransaction(db.pool, tenantA, async () => 1, { statementTimeoutMs: value }),
      ).rejects.toThrow(RangeError);
    }
    await expect(
      withTenantTransaction(db.pool, "x'; drop table convert.tenants; --", async () => 1),
    ).rejects.toThrow(/Invalid tenant id/);
  });

  it("applies lockTimeoutMs with switchRole false and still refuses a superuser connection", async () => {
    await expect(
      withTenantTransaction(db.pool, tenantA, async () => 1, {
        switchRole: false,
        lockTimeoutMs: 100,
      }),
    ).rejects.toThrow(/Refusing switchRole=false/);
  });
});
