import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { migrate, provisionTenant, withTenantTransaction } from "../src/index.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

const WORKFLOW_TABLES = ["workflow_runs", "workflow_steps", "workflow_signals"] as const;
const NEW_FUNCTIONS = {
  "convert.redact_tenant_shop_data(uuid)": "search_path=pg_catalog, convert, pg_temp",
  "convert.redact_customer_orders(uuid,text[])": "search_path=pg_catalog, convert, pg_temp",
  "convert.is_shopify_shop_claimed_by_other_tenant(uuid,text)":
    "search_path=pg_catalog, convert, pg_temp",
} as const;
const shop = () => `shop-${randomUUID().slice(0, 8)}.myshopify.com`;

describe("security wave S4 (migration 0015)", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  async function tenant(status: "active" | "paused" | "uninstalled" = "active"): Promise<string> {
    const { tenantId } = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${randomUUID()}`,
      host: "shopify",
      deployment: "shopify",
    });
    if (status !== "active") {
      await db.pool.query("update convert.tenants set status = $2 where tenant_id = $1", [
        tenantId,
        status,
      ]);
    }
    return tenantId;
  }

  async function seedRun(tenantId: string): Promise<string> {
    const runId = randomUUID();
    await db.pool.query(
      `insert into public.workflow_runs (run_id, workspace_id, workflow_name, idempotency_key, status)
       values ($1, $2, 'probe', $3, 'queued')`,
      [runId, tenantId, randomUUID()],
    );
    await db.pool.query(
      "insert into public.workflow_steps (run_id, step_id, status) values ($1, 'one', 'completed')",
      [runId],
    );
    await db.pool.query(
      "insert into public.workflow_signals (run_id, signal_name) values ($1, 'go')",
      [runId],
    );
    return runId;
  }

  const countAs = (tenantId: string, table: string) =>
    withTenantTransaction(
      db.pool,
      tenantId,
      async (client) =>
        (await client.query<{ n: number }>(`select count(*)::int as n from public.${table}`))
          .rows[0]!.n,
    );

  async function asRole<T>(role: string, body: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await db.pool.connect();
    try {
      await client.query(`begin; set local role ${role}`);
      return await body(client);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  }

  describe("H-10: workflow tables under tenant row-level security", () => {
    it("enables and forces RLS on all three tables", async () => {
      const res = await db.pool.query<{ relname: string; on: boolean; forced: boolean }>(
        `select relname, relrowsecurity as on, relforcerowsecurity as forced from pg_class
          where oid = any(array['public.workflow_runs', 'public.workflow_steps', 'public.workflow_signals']::regclass[])
          order by relname`,
      );
      expect(res.rows).toEqual([
        { relname: "workflow_runs", on: true, forced: true },
        { relname: "workflow_signals", on: true, forced: true },
        { relname: "workflow_steps", on: true, forced: true },
      ]);
    });

    it("shows convert_app only its own tenant's runs, steps and signals", async () => {
      const a = await tenant();
      const b = await tenant();
      await seedRun(a);
      const bRun = await seedRun(b);
      for (const table of WORKFLOW_TABLES) {
        expect(await countAs(a, table), table).toBe(1);
        expect(await countAs(b, table), table).toBe(1);
      }
      await withTenantTransaction(db.pool, a, async (client) => {
        const run = await client.query("select 1 from public.workflow_runs where run_id = $1", [
          bRun,
        ]);
        expect(run.rowCount).toBe(0);
        const changed = await client.query(
          "update public.workflow_runs set status = 'cancelled' where run_id = $1",
          [bRun],
        );
        expect(changed.rowCount).toBe(0);
      });
      const { rows } = await db.pool.query(
        "select status from public.workflow_runs where run_id = $1",
        [bRun],
      );
      expect(rows).toEqual([{ status: "queued" }]);
    });

    it("refuses convert_app writes into another tenant's workspace or run", async () => {
      const a = await tenant();
      const b = await tenant();
      const bRun = await seedRun(b);
      await expect(
        withTenantTransaction(db.pool, a, (client) =>
          client.query(
            `insert into public.workflow_runs (run_id, workspace_id, workflow_name, idempotency_key, status)
             values ($1, $2, 'probe', 'forged', 'queued')`,
            [randomUUID(), b],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        withTenantTransaction(db.pool, a, (client) =>
          client.query(
            "insert into public.workflow_signals (run_id, signal_name) values ($1, 'forged')",
            [bRun],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });

    it("lets convert_workflow_worker see every workspace, and makes no new role a login or BYPASSRLS", async () => {
      const a = await tenant();
      const b = await tenant();
      await seedRun(a);
      await seedRun(b);
      const seen = await asRole("convert_workflow_worker", async (client) =>
        (
          await client.query<{ workspace_id: string }>(
            "select distinct workspace_id from public.workflow_runs where workspace_id = any($1)",
            [[a, b]],
          )
        ).rows.map((r) => r.workspace_id),
      );
      expect(seen.toSorted()).toEqual([a, b].toSorted());
      const roles = await db.pool.query(
        `select rolname, rolcanlogin, rolsuper, rolbypassrls
           from pg_roles where rolname in ('convert_workflow_worker', 'convert_shop_lookup')
          order by rolname`,
      );
      expect(roles.rows).toEqual([
        {
          rolname: "convert_shop_lookup",
          rolcanlogin: false,
          rolsuper: false,
          rolbypassrls: false,
        },
        {
          rolname: "convert_workflow_worker",
          rolcanlogin: false,
          rolsuper: false,
          rolbypassrls: false,
        },
      ]);
    });
  });

  describe("H-10: audited shop and customer redaction functions", () => {
    it("pins pg_temp last, and grants EXECUTE to convert_app but not PUBLIC", async () => {
      for (const [fn, searchPath] of Object.entries(NEW_FUNCTIONS)) {
        const res = await db.pool.query<{ proconfig: string[]; secdef: boolean; pub: boolean }>(
          `select proconfig, prosecdef as secdef,
                  exists (select 1 from aclexplode(proacl) a where a.grantee = 0) as pub
             from pg_proc where oid = $1::regprocedure`,
          [fn],
        );
        expect(res.rows[0], fn).toMatchObject({ secdef: true, pub: false });
        expect(res.rows[0]!.proconfig, fn).toContain(searchPath);
        const app = await db.pool.query<{ ok: boolean }>(
          "select has_function_privilege('convert_app', $1, 'EXECUTE') as ok",
          [fn],
        );
        expect(app.rows[0]!.ok, fn).toBe(true);
      }
    });

    it("adds the per-order lookup indexes and a checked redaction kind", async () => {
      const idx = await db.pool.query<{ indexname: string }>(
        `select indexname from pg_indexes where schemaname = 'convert'
            and indexname in ('idx_convert_survey_responses_tenant_order',
                              'idx_convert_survey_impressions_tenant_order')
          order by indexname`,
      );
      expect(idx.rows.map((r) => r.indexname)).toEqual([
        "idx_convert_survey_impressions_tenant_order",
        "idx_convert_survey_responses_tenant_order",
      ]);
      const t = await tenant();
      await expect(
        db.pool.query(
          "insert into convert.gdpr_redaction_audit (tenant_id, deleted_receipt_count, redaction_kind) values ($1, 0, 'other')",
          [t],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("redact_tenant_shop_data purges config receipts and workflow runs of an uninstalled tenant only", async () => {
      const a = await tenant();
      const b = await tenant();
      for (const t of [a, b]) {
        await db.pool.query(
          `insert into convert.config_apply_receipts
             (tenant_id, idempotency_key, request_hash, plan_hash, before_revision, after_revision, actor, receipt_json)
           values ($1, 'k1', repeat('a', 64), 'sha256:' || repeat('b', 64), 'cfg_0000000000000000',
                   'cfg_0000000000000001', 'operator', '{"shopDomain":"x.myshopify.com"}')`,
          [t],
        );
        await seedRun(t);
      }
      await expect(
        withTenantTransaction(db.pool, a, (client) =>
          client.query("select convert.redact_tenant_shop_data($1)", [b]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        withTenantTransaction(db.pool, a, (client) =>
          client.query("select convert.redact_tenant_shop_data($1)", [a]),
        ),
      ).rejects.toThrow(/not uninstalled/);
      await expect(
        withTenantTransaction(db.pool, a, (client) =>
          client.query("delete from convert.config_apply_receipts"),
        ),
      ).rejects.toMatchObject({ code: "42501" });

      await db.pool.query(
        "update convert.tenants set status = 'uninstalled' where tenant_id = $1",
        [a],
      );
      const deleted = await withTenantTransaction(
        db.pool,
        a,
        async (client) =>
          (
            await client.query<{ n: number }>("select convert.redact_tenant_shop_data($1) as n", [
              a,
            ])
          ).rows[0]!.n,
      );
      expect(deleted).toBe(2);
      for (const table of WORKFLOW_TABLES) {
        const left = await db.pool.query<{ n: number }>(
          `select count(*)::int as n from public.${table} t
            where ${table === "workflow_runs" ? "t.workspace_id = $1" : "exists (select 1 from public.workflow_runs r where r.run_id = t.run_id and r.workspace_id = $1)"}`,
          [a],
        );
        expect(left.rows[0]!.n, table).toBe(0);
        expect(await countAs(b, table), table).toBe(1);
      }
      const receipts = await db.pool.query<{ tenant_id: string }>(
        "select tenant_id from convert.config_apply_receipts where tenant_id = any($1)",
        [[a, b]],
      );
      expect(receipts.rows).toEqual([{ tenant_id: b }]);
    });

    async function seedOrder(tenantId: string, orderId: string): Promise<void> {
      await db.pool.query(
        `insert into convert.survey_responses (tenant_id, survey_key, order_id, selected_option_key)
         values ($1, 'srv', $2, 'opt')`,
        [tenantId, orderId],
      );
      await db.pool.query(
        "insert into convert.survey_impressions (tenant_id, survey_key, order_id) values ($1, 'srv', $2)",
        [tenantId, orderId],
      );
      await db.pool.query(
        `insert into convert.experiment_exposures
           (tenant_id, experiment_key, variant_key, subject_token_hash, slot, order_id)
         values ($1, 'exp', 'a', $2, 'slot', $2)`,
        [tenantId, orderId],
      );
      await db.pool.query(
        `insert into convert.order_receipts (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, $2, '[]', 100, 'USD', now())`,
        [tenantId, orderId],
      );
      await db.pool.query(
        `insert into convert.post_purchase_changeset_ledger (tenant_id, reference_id, funnel_key, step_key)
         values ($1, $2, 'f', 's')`,
        [tenantId, orderId],
      );
      await db.pool.query(
        `insert into convert.post_purchase_funnel_state
           (tenant_id, reference_id, funnel_key, current_step_key, step_started_at)
         values ($1, $2, 'f', 's', now())`,
        [tenantId, orderId],
      );
    }

    const ORDER_TABLES = {
      survey_responses: "order_id",
      survey_impressions: "order_id",
      experiment_exposures: "order_id",
      order_receipts: "order_id",
      post_purchase_changeset_ledger: "reference_id",
      post_purchase_funnel_state: "reference_id",
    } as const;

    async function orderRows(tenantId: string, orderId: string): Promise<number> {
      let total = 0;
      for (const [table, column] of Object.entries(ORDER_TABLES)) {
        const res = await db.pool.query<{ n: number }>(
          `select count(*)::int as n from convert.${table} where tenant_id = $1 and ${column} = $2`,
          [tenantId, orderId],
        );
        total += res.rows[0]!.n;
      }
      return total;
    }

    const redact = (tenantId: string, ids: (string | null)[] | null, as = tenantId) =>
      withTenantTransaction(
        db.pool,
        as,
        async (client) =>
          (
            await client.query<{ n: number }>(
              "select convert.redact_customer_orders($1, $2) as n",
              [tenantId, ids],
            )
          ).rows[0]!.n,
      );

    const customerAudit = async (tenantId: string) =>
      (
        await db.pool.query<{ deleted_receipt_count: number }>(
          `select deleted_receipt_count from convert.gdpr_redaction_audit
            where tenant_id = $1 and redaction_kind = 'customer' order by redacted_at`,
          [tenantId],
        )
      ).rows.map((r) => r.deleted_receipt_count);

    it("redact_customer_orders erases only the named orders of the caller's tenant, and audits it", async () => {
      const a = await tenant();
      const b = await tenant();
      await seedOrder(a, "gid://shopify/Order/1");
      await seedOrder(a, "gid://shopify/Order/2");
      await seedOrder(b, "gid://shopify/Order/1");

      expect(
        await redact(a, ["gid://shopify/Order/1", "1", "", null, "gid://shopify/Order/1"]),
      ).toBe(6);
      expect(await orderRows(a, "gid://shopify/Order/1")).toBe(0);
      expect(await orderRows(a, "gid://shopify/Order/2")).toBe(6);
      expect(await orderRows(b, "gid://shopify/Order/1")).toBe(6);
      expect(await customerAudit(a)).toEqual([1]);
      expect(await customerAudit(b)).toEqual([]);

      expect(await redact(a, ["gid://shopify/Order/1"])).toBe(0);
      expect(await customerAudit(a)).toEqual([1, 0]);
    });

    it("redact_customer_orders refuses another tenant, caps the batch and ignores empty input", async () => {
      const a = await tenant();
      const b = await tenant("uninstalled");
      await seedOrder(b, "gid://shopify/Order/9");
      await expect(redact(b, ["gid://shopify/Order/9"], a)).rejects.toMatchObject({
        code: "42501",
      });
      expect(await orderRows(b, "gid://shopify/Order/9")).toBe(6);
      await expect(
        redact(
          a,
          Array.from({ length: 1001 }, (_, i) => `gid://shopify/Order/${i + 1}`),
        ),
      ).rejects.toMatchObject({ code: "22023" });
      expect(await redact(a, [])).toBe(0);
      expect(await redact(a, null)).toBe(0);
      expect(await redact(a, ["", "  ", null])).toBe(0);
      expect(await customerAudit(a)).toEqual([]);
      // An uninstalled tenant can still erase a customer's orders.
      expect(await redact(b, ["gid://shopify/Order/9"])).toBe(6);
    });
  });

  describe("L-3: narrow shop ownership check for tenant-scoped config writes", () => {
    const connect = (tenantId: string, shopDomain: string) =>
      withTenantTransaction(db.pool, tenantId, (client) =>
        client.query(
          `insert into convert.host_connections (tenant_id, host, deployment, shop_domain, api_version, status)
           values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')`,
          [tenantId, shopDomain],
        ),
      );

    const claimed = (tenantId: string, domain: string, as = tenantId) =>
      withTenantTransaction(
        db.pool,
        as,
        async (client) =>
          (
            await client.query<{ taken: boolean }>(
              "select convert.is_shopify_shop_claimed_by_other_tenant($1, $2) as taken",
              [tenantId, domain],
            )
          ).rows[0]!.taken,
      );

    it("answers only yes or no to convert_app, and never for another tenant's scope", async () => {
      const domain = shop();
      const owner = await tenant();
      const other = await tenant();
      await connect(owner, domain);
      expect(await claimed(other, domain)).toBe(true);
      expect(await claimed(other, `  ${domain.toUpperCase()}\t`)).toBe(true);
      expect(await claimed(owner, domain)).toBe(false);
      expect(await claimed(other, shop())).toBe(false);
      expect(await claimed(other, "")).toBe(false);
      await expect(claimed(owner, domain, other)).rejects.toMatchObject({ code: "42501" });
      await db.pool.query(
        "update convert.tenants set status = 'uninstalled' where tenant_id = $1",
        [owner],
      );
      expect(await claimed(other, domain)).toBe(false);
    });

    it("hands both lookups to a NOLOGIN BYPASSRLS owner that can only read tenants and connections", async () => {
      const owners = await db.pool.query<{ owner: string }>(
        `select distinct proowner::regrole::text as owner from pg_proc
          where oid = any(array['convert.resolve_active_shopify_tenant(text)',
                                'convert.is_shopify_shop_claimed_by_other_tenant(uuid,text)']::regprocedure[])`,
      );
      expect(owners.rows).toEqual([{ owner: "convert_shop_lookup_owner" }]);
      const role = await db.pool.query(
        `select rolcanlogin, rolsuper, rolbypassrls,
                has_table_privilege(rolname, 'convert.tenants', 'SELECT') as tenants,
                has_table_privilege(rolname, 'convert.host_connections', 'SELECT') as connections,
                has_table_privilege(rolname, 'convert.order_receipts', 'SELECT') as receipts,
                has_table_privilege(rolname, 'convert.tenants', 'UPDATE') as write
           from pg_roles where rolname = 'convert_shop_lookup_owner'`,
      );
      expect(role.rows).toEqual([
        {
          rolcanlogin: false,
          rolsuper: false,
          rolbypassrls: true,
          tenants: true,
          connections: true,
          receipts: false,
          write: false,
        },
      ]);
    });
  });
});

describe("security wave S4 on a freshly migrated database", () => {
  let pool: pg.Pool;
  let admin: pg.Client;
  const name = `s4_${randomBytes(6).toString("hex")}`;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: inject("pgAdminUrl") });
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(inject("pgAdminUrl"));
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 2 });
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  it("revokes TEMP on the database from every role it creates", async () => {
    const res = await pool.query<{ rolname: string; temp: boolean }>(
      `select rolname, has_database_privilege(rolname, current_database(), 'TEMP') as temp
         from pg_roles
        where rolname in ('convert_workflow_worker', 'convert_shop_lookup', 'convert_shop_lookup_owner')
        order by rolname`,
    );
    expect(res.rows).toEqual([
      { rolname: "convert_shop_lookup", temp: false },
      { rolname: "convert_shop_lookup_owner", temp: false },
      { rolname: "convert_workflow_worker", temp: false },
    ]);
  });
});
