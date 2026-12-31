import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, withTenantTransaction } from "../src/index.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

const TABLE = "convert.post_purchase_funnel_state";

describe("PG18 migration 0014 (post-purchase funnel state)", () => {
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

  const insert = (scope: string, row: { tenantId: string; referenceId?: string; extra?: string }) =>
    withTenantTransaction(db.pool, scope, (client) =>
      client.query(
        `insert into ${TABLE} (workspace_id, reference_id, funnel_key, current_step_key, step_started_at${row.extra ? ", " + row.extra.split("=")[0] : ""})
         values ($1, $2, 'main', 'first', now()${row.extra ? ", " + row.extra.split("=").slice(1).join("=") : ""})`,
        [row.tenantId, row.referenceId ?? randomUUID()],
      ),
    );

  it("has FORCE RLS, one strict tenant policy and least-privilege grants", async () => {
    const rls = await db.pool.query(
      `select relrowsecurity, relforcerowsecurity from pg_class where oid = '${TABLE}'::regclass`,
    );
    expect(rls.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    const policy = await db.pool.query<{ qual: string; with_check: string }>(
      "select qual, with_check from pg_policies where schemaname = 'convert' and tablename = 'post_purchase_funnel_state'",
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
        `select has_table_privilege('convert_app', '${TABLE}', $1) as ok`,
        [privilege],
      );
      expect(granted.rows, privilege).toEqual([{ ok: expected }]);
    }
  });

  it("keys rows by (tenant, reference) with defaults for history, accepted variants and signed steps", async () => {
    const pk = await db.pool.query<{ column: string }>(
      `select a.attname as column from pg_index i
         cross join lateral unnest(i.indkey) with ordinality key(attnum, position)
         join pg_attribute a on a.attrelid = i.indrelid and a.attnum = key.attnum
        where i.indrelid = '${TABLE}'::regclass and i.indisprimary order by key.position`,
    );
    expect(pk.rows.map((r) => r.column)).toEqual(["workspace_id", "reference_id"]);

    const a = await tenant();
    const referenceId = randomUUID();
    await insert(a, { tenantId: a, referenceId });
    const row = await withTenantTransaction(db.pool, a, (client) =>
      client.query(
        `select step_history, accepted_variant_ids, signed_steps from ${TABLE} where reference_id = $1`,
        [referenceId],
      ),
    );
    expect(row.rows).toEqual([{ step_history: [], accepted_variant_ids: [], signed_steps: 0 }]);
    await expect(insert(a, { tenantId: a, referenceId })).rejects.toMatchObject({ code: "23505" });
  });

  it("rejects non-array JSON and negative signed steps", async () => {
    const a = await tenant();
    for (const extra of [
      `step_history='{}'::jsonb`,
      `accepted_variant_ids='"x"'::jsonb`,
      "signed_steps=-1",
    ]) {
      await expect(insert(a, { tenantId: a, extra }), extra).rejects.toMatchObject({
        code: "23514",
      });
    }
  });

  it("isolates tenants and refuses cross-tenant or unscoped access", async () => {
    const a = await tenant();
    const b = await tenant();
    await insert(a, { tenantId: a });
    const seenByB = await withTenantTransaction(db.pool, b, (client) =>
      client.query(`select * from ${TABLE}`),
    );
    expect(seenByB.rows).toEqual([]);
    const updated = await withTenantTransaction(db.pool, b, (client) =>
      client.query(`update ${TABLE} set signed_steps = 5 where workspace_id = $1`, [a]),
    );
    expect(updated.rowCount).toBe(0);
    await expect(insert(b, { tenantId: a })).rejects.toMatchObject({ code: "42501" });

    const app = await db.pool.connect();
    try {
      await app.query("begin");
      await app.query("set local role convert_app");
      expect((await app.query(`select * from ${TABLE}`)).rows).toEqual([]);
      await app.query("rollback");
    } finally {
      app.release();
    }
  });

  it("cascades with its tenant", async () => {
    const a = await tenant();
    await insert(a, { tenantId: a });
    await db.pool.query("delete from convert.tenants where workspace_id = $1", [a]);
    const left = await db.pool.query(
      `select count(*)::int as n from ${TABLE} where workspace_id = $1`,
      [a],
    );
    expect(left.rows).toEqual([{ n: 0 }]);
  });
});
