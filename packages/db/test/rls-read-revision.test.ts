import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, readTenantRevision, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";

describe("PG18 readTenantRevision", () => {
  let db: TestDb;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb();
    tenantA = (
      await provisionTenant(db.pool, { tenantKey: "rev-a", host: "commerce", deployment: "test" })
    ).tenantId;
    tenantB = (
      await provisionTenant(db.pool, { tenantKey: "rev-b", host: "commerce", deployment: "test" })
    ).tenantId;
  });

  afterAll(async () => db.drop());

  it("reads status and the revision tuple of the scoped tenant in one round-trip", async () => {
    await db.pool.query(
      "update convert.tenants set snapshot_revision = 41, config_version = 3 where workspace_id = $1",
      [tenantA],
    );
    let queries = 0;
    const statements: string[] = [];
    const counting = {
      connect: async () => {
        const client = await db.pool.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        const release = client.release.bind(client);
        (client as { query: unknown }).query = (...args: unknown[]) => {
          queries++;
          statements.push(String(args[0]));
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
    expect(await readTenantRevision(counting, tenantA.toUpperCase())).toEqual({
      status: "active",
      config_version: 3,
      snapshot_revision: "41",
    });
    expect(queries).toBe(1);
    expect(statements[0]).toContain("set_config('app.workspace_id'");
    expect(statements[0]).not.toContain("app.current_tenant_id");
  });

  it("returns null for an unknown tenant and never sees another tenant's row", async () => {
    expect(await readTenantRevision(db.pool, "00000000-0000-4000-8000-000000000000")).toBeNull();
    await db.pool.query("update convert.tenants set status = 'paused' where workspace_id = $1", [
      tenantB,
    ]);
    expect((await readTenantRevision(db.pool, tenantB))?.status).toBe("paused");
    expect((await readTenantRevision(db.pool, tenantA))?.status).toBe("active");
    // FORCE RLS: under tenant A's scope, tenant B's row does not exist.
    const crossTenant = await withTenantTransaction(db.pool, tenantA, async (client) => {
      const res = await client.query("select 1 from convert.tenants where workspace_id = $1", [
        tenantB,
      ]);
      return res.rowCount;
    });
    expect(crossTenant).toBe(0);
  });

  it("rejects invalid tenant ids and timeouts before touching the pool", async () => {
    const refusing = {
      connect: () => {
        throw new Error("must not connect");
      },
    } as unknown as pg.Pool;
    for (const bad of ["x'; drop table convert.tenants; --", "not-a-uuid", ""]) {
      await expect(readTenantRevision(refusing, bad)).rejects.toThrow(/Invalid tenant id/);
    }
    for (const value of [0, -1, 1.5, Number.NaN, "25" as unknown as number]) {
      await expect(
        readTenantRevision(refusing, tenantA, { statementTimeoutMs: value }),
      ).rejects.toThrow(RangeError);
    }
  });

  it("keeps the switchRole false superuser refusal and works for a NOBYPASSRLS login", async () => {
    await expect(readTenantRevision(db.pool, tenantA, { switchRole: false })).rejects.toThrow(
      /SUPERUSER or BYPASSRLS/,
    );
    await db.pool.query(
      "create role rev_login login nosuperuser nobypassrls in role convert_app password 'rev-login'",
    );
    const url = new URL(db.connectionString);
    url.username = "rev_login";
    url.password = "rev-login";
    const login = new TestPool({ connectionString: url.toString(), max: 1 });
    try {
      expect(await readTenantRevision(login, tenantA, { switchRole: false })).toMatchObject({
        status: "active",
        config_version: 3,
      });
      expect(await readTenantRevision(login, tenantB, { switchRole: false })).toMatchObject({
        status: "paused",
      });
    } finally {
      await login.end();
      await db.pool.query("drop role rev_login");
    }
  });

  it("times out under statementTimeoutMs and returns a clean connection to the pool", async () => {
    const single = new TestPool({ connectionString: db.connectionString, max: 1 });
    const locker = new pg.Client({ connectionString: db.connectionString });
    await locker.connect();
    try {
      const before = await single.query<{ pid: number; role: string }>(
        "select pg_backend_pid() as pid, current_user as role",
      );
      await locker.query("begin; lock table convert.tenants in access exclusive mode");
      await expect(readTenantRevision(single, tenantA, { statementTimeoutMs: 50 })).rejects.toThrow(
        /statement timeout/,
      );
      const state = await single.query<{
        pid: number;
        role: string;
        tenant: string | null;
        legacy: string | null;
        tx: string;
      }>(
        `select pg_backend_pid() as pid, current_user as role,
                nullif(current_setting('app.workspace_id', true), '') as tenant,
                nullif(current_setting('app.current_tenant_id', true), '') as legacy,
                current_setting('statement_timeout') as tx`,
      );
      expect(state.rows[0]).toEqual({
        pid: before.rows[0]!.pid,
        role: before.rows[0]!.role,
        tenant: null,
        legacy: null,
        tx: "0",
      });
      expect(state.rows[0]!.role).not.toBe("convert_app");
      await locker.query("rollback");
      expect((await readTenantRevision(single, tenantB))?.status).toBe("paused");
    } finally {
      await locker.end();
      await single.end();
    }
  });
});
