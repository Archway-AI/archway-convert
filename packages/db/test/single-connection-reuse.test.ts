import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";

describe("PG18 single physical connection reuse across tenants", () => {
  let db: TestDb;
  let single: pg.Pool;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb();
    for (const [n, assign] of [
      ["a", (id: string) => (tenantA = id)],
      ["b", (id: string) => (tenantB = id)],
    ] as const) {
      const { tenantId } = await provisionTenant(db.pool, {
        tenantKey: `reuse-${n}`,
        host: "commerce",
        deployment: "test",
      });
      assign(tenantId);
      await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query(
          "insert into convert.tenant_order_counters (workspace_id, order_count) values ($1, 5)",
          [tenantId],
        ),
      );
    }
    // One socket: every transaction below provably runs on the same backend.
    single = new TestPool({ connectionString: db.connectionString, max: 1 });
  });

  afterAll(async () => {
    await single.end();
    await db.drop();
  });

  const backendPid = (tenantId: string) =>
    withTenantTransaction(single, tenantId, async (client) => {
      const res = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
      return res.rows[0]!.pid;
    });

  /** Tenant B on the reused connection must see its own scope, the login role, and only its own rows. */
  async function expectCleanFollowUp(pid: number) {
    const seen = await withTenantTransaction(single, tenantB, async (client) => {
      const res = await client.query<{
        pid: number;
        tenant: string;
        legacy: string | null;
        role: string;
        rows: string[];
      }>(
        `select pg_backend_pid() as pid,
                current_setting('app.workspace_id', true) as tenant,
                nullif(current_setting('app.current_tenant_id', true), '') as legacy,
                current_user as role,
                (select coalesce(array_agg(workspace_id::text), '{}') from convert.tenant_order_counters) as rows`,
      );
      return res.rows[0]!;
    });
    expect(seen.pid).toBe(pid);
    expect(seen.tenant).toBe(tenantB);
    expect(seen.legacy).toBeNull();
    expect(seen.role).toBe("convert_app");
    expect(seen.rows).toEqual([tenantB]);

    // Outside any transaction nothing of either tenant survives on the connection.
    const client = await single.connect();
    try {
      const idle = await client.query<{
        tenant: string | null;
        legacy: string | null;
        role: string;
      }>(
        "select nullif(current_setting('app.workspace_id', true), '') as tenant, nullif(current_setting('app.current_tenant_id', true), '') as legacy, current_user as role",
      );
      expect(idle.rows[0]!.tenant).toBeNull();
      expect(idle.rows[0]!.legacy).toBeNull();
      expect(idle.rows[0]!.role).not.toBe("convert_app");
    } finally {
      client.release();
    }
  }

  it("does not leak tenant A's scope or role after a failed query", async () => {
    const pid = await backendPid(tenantA);
    await expect(
      withTenantTransaction(single, tenantA, async (client) => {
        await client.query("select count(*) from convert.tenant_order_counters");
        await client.query("select 1 from convert.no_such_table");
      }),
    ).rejects.toMatchObject({ code: "42P01" });
    await expectCleanFollowUp(pid);
  });

  it("does not leak tenant A's scope or role after a beforeCommit failure", async () => {
    const pid = await backendPid(tenantA);
    await expect(
      withTenantTransaction(
        single,
        tenantA,
        (client) => client.query("update convert.tenant_order_counters set order_count = 99"),
        {
          beforeCommit: () => {
            throw new Error("beforeCommit refused");
          },
        },
      ),
    ).rejects.toThrow("beforeCommit refused");
    // The write rolled back with the failed commit hook.
    const kept = await withTenantTransaction(single, tenantA, (client) =>
      client.query<{ order_count: string }>(
        "select order_count from convert.tenant_order_counters",
      ),
    );
    expect(Number(kept.rows[0]!.order_count)).toBe(5);
    await expectCleanFollowUp(pid);
  });
});
