import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { migrate, provisionTenant, withTenantTransaction } from "../src/index.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";
import { seedLegacyTenant, withLegacyTenantTransaction } from "./support/legacy-tenant.ts";

const WORKFLOW_TABLES = ["workflow_runs", "workflow_steps", "workflow_signals"] as const;
const NEW_FUNCTIONS = {
  "convert.redact_tenant_shop_data(uuid)": "search_path=pg_catalog, convert, pg_temp",
  "convert.redact_customer_orders(uuid,text[])": "search_path=pg_catalog, convert, pg_temp",
  "convert.link_post_purchase_orders(uuid,text[],text[])":
    "search_path=pg_catalog, convert, pg_temp",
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
      await db.pool.query("update convert.tenants set status = $2 where workspace_id = $1", [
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
                  exists (
                    select 1 from aclexplode(coalesce(proacl, acldefault('f', proowner))) a
                     where a.grantee = 0 and a.privilege_type = 'EXECUTE'
                  ) as pub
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
            and indexname in ('idx_convert_survey_responses_workspace_order',
                              'idx_convert_survey_impressions_workspace_order')
          order by indexname`,
      );
      expect(idx.rows.map((r) => r.indexname)).toEqual([
        "idx_convert_survey_impressions_workspace_order",
        "idx_convert_survey_responses_workspace_order",
      ]);
      const partial = await db.pool.query<{ indexname: string; indexdef: string }>(
        `select indexname, indexdef from pg_indexes where schemaname = 'convert'
            and indexname in ('idx_convert_pp_ledger_workspace_order', 'idx_convert_pp_funnel_workspace_order')
          order by indexname`,
      );
      expect(partial.rows.map((r) => r.indexname)).toEqual([
        "idx_convert_pp_funnel_workspace_order",
        "idx_convert_pp_ledger_workspace_order",
      ]);
      for (const row of partial.rows) {
        expect(row.indexdef).toContain("(workspace_id, order_id) WHERE (order_id IS NOT NULL)");
      }
      const t = await tenant();
      await expect(
        db.pool.query(
          "insert into convert.gdpr_redaction_audit (workspace_id, deleted_receipt_count, redaction_kind) values ($1, 0, 'other')",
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
             (workspace_id, idempotency_key, request_hash, plan_hash, before_revision, after_revision, actor, receipt_json)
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
        "update convert.tenants set status = 'uninstalled' where workspace_id = $1",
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
      const receipts = await db.pool.query<{ workspace_id: string }>(
        "select workspace_id from convert.config_apply_receipts where workspace_id = any($1)",
        [[a, b]],
      );
      expect(receipts.rows).toEqual([{ workspace_id: b }]);
    });

    async function seedOrder(tenantId: string, orderId: string): Promise<void> {
      await db.pool.query(
        `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key)
         values ($1, 'srv', $2, 'opt')`,
        [tenantId, orderId],
      );
      await db.pool.query(
        "insert into convert.survey_impressions (workspace_id, survey_key, order_id) values ($1, 'srv', $2)",
        [tenantId, orderId],
      );
      await db.pool.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, slot, order_id)
         values ($1, 'exp', 'a', $2, 'slot', $2)`,
        [tenantId, orderId],
      );
      await db.pool.query(
        `insert into convert.order_receipts (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, $2, '[]', 100, 'USD', now())`,
        [tenantId, orderId],
      );
      await db.pool.query(
        `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
         values ($1, $2, 'f', 's')`,
        [tenantId, orderId],
      );
      await db.pool.query(
        `insert into convert.post_purchase_funnel_state
           (workspace_id, reference_id, funnel_key, current_step_key, step_started_at)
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
          `select count(*)::int as n from convert.${table} where workspace_id = $1 and ${column} = $2`,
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
            where workspace_id = $1 and redaction_kind = 'customer' order by redacted_at`,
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

  describe("H-10: post-purchase rows, order counters, co-purchase signals and the config audit log", () => {
    const redactOrders = (tenantId: string, ids: string[]) =>
      withTenantTransaction(
        db.pool,
        tenantId,
        async (client) =>
          (
            await client.query<{ n: number }>(
              "select convert.redact_customer_orders($1, $2) as n",
              [tenantId, ids],
            )
          ).rows[0]!.n,
      );

    async function ledger(tenantId: string, ref: string, step: string, orderId: string | null) {
      await db.pool.query(
        `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key, order_id)
         values ($1, $2, 'f', $3, $4)`,
        [tenantId, ref, step, orderId],
      );
    }

    async function funnelState(tenantId: string, ref: string, orderId: string | null) {
      await db.pool.query(
        `insert into convert.post_purchase_funnel_state
           (workspace_id, reference_id, funnel_key, current_step_key, step_started_at, order_id)
         values ($1, $2, 'f', 's', now(), $3)`,
        [tenantId, ref, orderId],
      );
    }

    async function postPurchaseRows(tenantId: string, ref: string): Promise<[number, number]> {
      const res = await db.pool.query<{ ledger: number; funnel: number }>(
        `select (select count(*)::int from convert.post_purchase_changeset_ledger
                  where workspace_id = $1 and reference_id = $2) as ledger,
                (select count(*)::int from convert.post_purchase_funnel_state
                  where workspace_id = $1 and reference_id = $2) as funnel`,
        [tenantId, ref],
      );
      return [res.rows[0]!.ledger, res.rows[0]!.funnel];
    }

    it("adds a nullable order_id to both post-purchase tables", async () => {
      const cols = await db.pool.query<{
        table_name: string;
        is_nullable: string;
        data_type: string;
      }>(
        `select table_name, is_nullable, data_type from information_schema.columns
          where table_schema = 'convert' and column_name = 'order_id'
            and table_name in ('post_purchase_changeset_ledger', 'post_purchase_funnel_state')
          order by table_name`,
      );
      expect(cols.rows).toEqual([
        { table_name: "post_purchase_changeset_ledger", is_nullable: "YES", data_type: "text" },
        { table_name: "post_purchase_funnel_state", is_nullable: "YES", data_type: "text" },
      ]);
    });

    it("erases post-purchase rows keyed by a checkout reference, by order id or by a shared reference", async () => {
      const a = await tenant();
      const b = await tenant();
      // A checkout UUID reference, distinct from the order: only the ledger's first row recorded the order.
      const ref = randomUUID();
      await ledger(a, ref, "s1", "gid://shopify/Order/123");
      await ledger(a, ref, "s2", null);
      await funnelState(a, ref, null);
      // A legacy row that recorded the bare numeric id.
      const legacy = randomUUID();
      await ledger(a, legacy, "s1", "123");
      await funnelState(a, legacy, "123");
      // Only the funnel state recorded this order.
      const funnelOnly = randomUUID();
      await ledger(a, funnelOnly, "s1", null);
      await funnelState(a, funnelOnly, "gid://shopify/Order/125");
      // Unrelated orders, and the same order id in another tenant.
      const unrelated = randomUUID();
      await ledger(a, unrelated, "s1", "gid://shopify/Order/124");
      await funnelState(a, unrelated, "gid://shopify/Order/124");
      const otherTenant = randomUUID();
      await ledger(b, otherTenant, "s1", "gid://shopify/Order/123");
      await funnelState(b, otherTenant, "gid://shopify/Order/123");

      expect(await redactOrders(a, ["gid://shopify/Order/123", "123"])).toBe(5);
      expect(await postPurchaseRows(a, ref)).toEqual([0, 0]);
      expect(await postPurchaseRows(a, legacy)).toEqual([0, 0]);
      expect(await postPurchaseRows(a, funnelOnly)).toEqual([1, 1]);
      expect(await redactOrders(a, ["gid://shopify/Order/125"])).toBe(2);
      expect(await postPurchaseRows(a, funnelOnly)).toEqual([0, 0]);
      expect(await postPurchaseRows(a, unrelated)).toEqual([1, 1]);
      expect(await postPurchaseRows(b, otherTenant)).toEqual([1, 1]);
    });

    const link = (tenantId: string, refs: string[], orders: string[], scope = tenantId) =>
      withTenantTransaction(
        db.pool,
        scope,
        async (client) =>
          (
            await client.query<{ n: number }>(
              "select convert.link_post_purchase_orders($1, $2, $3) as n",
              [tenantId, refs, orders],
            )
          ).rows[0]!.n,
      );

    it("link_post_purchase_orders fills only empty order ids, only in the caller's tenant", async () => {
      const a = await tenant();
      const b = await tenant();
      const ref = randomUUID();
      const linkedAlready = randomUUID();
      await ledger(a, ref, "s1", null);
      await funnelState(a, ref, null);
      await ledger(a, linkedAlready, "s1", "gid://shopify/Order/1");
      await ledger(b, ref, "s1", null);
      const orderIds = async (tenantId: string, reference: string) =>
        (
          await db.pool.query<{ order_id: string | null }>(
            `select order_id from convert.post_purchase_changeset_ledger where workspace_id = $1 and reference_id = $2
             union all
             select order_id from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = $2`,
            [tenantId, reference],
          )
        ).rows.map((r) => r.order_id);

      // A repeated reference links the first order given.
      expect(
        await link(
          a,
          [ref, ref, linkedAlready],
          ["gid://shopify/Order/7", "gid://shopify/Order/8", "gid://shopify/Order/9"],
        ),
      ).toBe(2);
      expect(await orderIds(a, ref)).toEqual(["gid://shopify/Order/7", "gid://shopify/Order/7"]);
      expect(await orderIds(a, linkedAlready)).toEqual(["gid://shopify/Order/1"]);
      expect(await orderIds(b, ref)).toEqual([null]);
      expect(await link(a, [ref], ["gid://shopify/Order/8"])).toBe(0);
      expect(await link(a, [], [])).toBe(0);

      await expect(link(b, [ref], ["gid://shopify/Order/7"], a)).rejects.toMatchObject({
        code: "42501",
      });
      await expect(link(a, [ref], [])).rejects.toMatchObject({ code: "22023" });
      expect(await orderIds(b, ref)).toEqual([null]);
    });

    it("link_post_purchase_orders skips blank references and order ids, and a blank order id is never stored", async () => {
      const a = await tenant();
      const ref = randomUUID();
      await ledger(a, ref, "s1", null);
      await funnelState(a, ref, null);
      const orderIds = async (reference: string) =>
        (
          await db.pool.query<{ order_id: string | null }>(
            `select order_id from convert.post_purchase_changeset_ledger where workspace_id = $1 and reference_id = $2
             union all
             select order_id from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = $2`,
            [a, reference],
          )
        ).rows.map((r) => r.order_id);

      // Rows stored under whitespace references exist, so a refused link is proven by the filter, not a missing row.
      const blankRefs = ["   ", "\t", "\n", " \t\r\n "];
      for (const blankRef of blankRefs) {
        await ledger(a, blankRef, "s1", null);
        await funnelState(a, blankRef, null);
      }

      // Blank references link nothing; blank order ids for a real reference do not claim it before the valid one.
      expect(
        await link(
          a,
          ["", ...blankRefs, ref, ref, ref, ref, ref, ref],
          [
            "gid://shopify/Order/4",
            "gid://shopify/Order/5",
            "gid://shopify/Order/6",
            "gid://shopify/Order/7",
            "gid://shopify/Order/8",
            "",
            "   ",
            "\t",
            "\n",
            " \t\r\n ",
            "\t gid://shopify/Order/77 \n",
          ],
        ),
      ).toBe(2);
      expect(await orderIds(ref)).toEqual(["gid://shopify/Order/77", "gid://shopify/Order/77"]);
      for (const blankRef of blankRefs) {
        expect(await orderIds(blankRef)).toEqual([null, null]);
      }

      const blank = randomUUID();
      for (const blankOrderId of ["", "   ", "\t", "\n", " \t\r\n "]) {
        await expect(ledger(a, blank, "s1", blankOrderId)).rejects.toMatchObject({ code: "23514" });
        await expect(funnelState(a, blank, blankOrderId)).rejects.toMatchObject({ code: "23514" });
      }
    });

    it("erases post-purchase rows an erased receipt names by checkout token or order token", async () => {
      const a = await tenant();
      const checkout = randomUUID();
      const token = randomUUID();
      const other = randomUUID();
      await db.pool.query(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at, checkout_token, order_token)
         values ($1, 'gid://shopify/Order/31', '[]', 100, 'USD', now(), $2, $3),
                ($1, 'gid://shopify/Order/32', '[]', 100, 'USD', now(), $4, null)`,
        [a, checkout, token, other],
      );
      await funnelState(a, checkout, null);
      await ledger(a, token, "s1", null);
      await funnelState(a, other, null);
      expect(await redactOrders(a, ["gid://shopify/Order/31", "31"])).toBe(3);
      expect(await postPurchaseRows(a, checkout)).toEqual([0, 0]);
      expect(await postPurchaseRows(a, token)).toEqual([0, 0]);
      expect(await postPurchaseRows(a, other)).toEqual([0, 1]);
    });

    it("takes erased receipts off the order counter and drops co-purchase signals built from them", async () => {
      const a = await tenant();
      const b = await tenant();
      for (const t of [a, b]) {
        for (const order of ["gid://shopify/Order/1", "gid://shopify/Order/2"]) {
          await db.pool.query(
            `insert into convert.order_receipts (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
             values ($1, $2, '[]', 100, 'USD', now())`,
            [t, order],
          );
        }
        await db.pool.query(
          `insert into convert.tenant_order_counters (workspace_id, order_count, next_copurchase_refresh_at_order)
           values ($1, 2, 100)
           on conflict (workspace_id) do update set order_count = 2, next_copurchase_refresh_at_order = 100`,
          [t],
        );
        await db.pool.query(
          `insert into convert.copurchase_edges
             (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count)
           values ($1, 'p1', 'p2', 'v2', 2)`,
          [t],
        );
        await db.pool.query(
          "insert into convert.copurchase_product_counts (workspace_id, product_id, order_count) values ($1, 'p1', 2)",
          [t],
        );
        await db.pool.query(
          "insert into convert.copurchase_variant_counts (workspace_id, variant_id, order_count) values ($1, 'v2', 2)",
          [t],
        );
      }
      const state = async (t: string) =>
        (
          await db.pool.query(
            `select c.order_count::int as orders, c.next_copurchase_refresh_at_order::int as next_refresh,
                    c.copurchase_rebuild_required as rebuild,
                    (select count(*)::int from convert.copurchase_edges e where e.workspace_id = c.workspace_id) as edges,
                    (select count(*)::int from convert.copurchase_product_counts p where p.workspace_id = c.workspace_id) as products,
                    (select count(*)::int from convert.copurchase_variant_counts v where v.workspace_id = c.workspace_id) as variants
               from convert.tenant_order_counters c where c.workspace_id = $1`,
            [t],
          )
        ).rows[0];

      expect(await redactOrders(a, ["gid://shopify/Order/1", "1"])).toBe(1);
      // The next order ingestion, or an explicit rebuild, rebuilds the matrix from what remains.
      expect(await state(a)).toEqual({
        orders: 1,
        next_refresh: 2,
        rebuild: true,
        edges: 0,
        products: 0,
        variants: 0,
      });
      expect(await state(b)).toEqual({
        orders: 2,
        next_refresh: 100,
        rebuild: false,
        edges: 1,
        products: 1,
        variants: 1,
      });
      // An order without a receipt changes neither.
      expect(await redactOrders(a, ["gid://shopify/Order/999"])).toBe(0);
      expect(await state(a)).toEqual({
        orders: 1,
        next_refresh: 2,
        rebuild: true,
        edges: 0,
        products: 0,
        variants: 0,
      });
    });

    it("scrubs the actor, digest and summary of an uninstalled tenant's audit rows and nothing else", async () => {
      const a = await tenant();
      const b = await tenant();
      for (const t of [a, b]) {
        await db.pool.query(
          `insert into convert.config_audit_log (workspace_id, from_version, to_version, profile_digest, actor, summary_json)
           values ($1, 0, 1, 'sha256:merchant-digest', 'merchant-operator',
                   '{"action":"promote_winner","experimentKey":"exp_secret","winnerVariantKey":"variant_secret"}')`,
          [t],
        );
      }
      const before = await db.pool.query(
        "select audit_id, from_version, to_version, applied_at from convert.config_audit_log where workspace_id = $1",
        [a],
      );
      for (const sql of [
        "update convert.config_audit_log set actor = 'x'",
        "delete from convert.config_audit_log",
      ]) {
        await expect(
          withTenantTransaction(db.pool, a, (client) => client.query(sql)),
        ).rejects.toMatchObject({ code: "42501" });
      }
      await db.pool.query(
        "update convert.tenants set status = 'uninstalled' where workspace_id = $1",
        [a],
      );
      const scrub = () =>
        withTenantTransaction(
          db.pool,
          a,
          async (client) =>
            (
              await client.query<{ n: number }>("select convert.redact_tenant_shop_data($1) as n", [
                a,
              ])
            ).rows[0]!.n,
        );
      expect(await scrub()).toBe(1);
      expect(await scrub()).toBe(0);
      const after = await db.pool.query(
        `select audit_id, from_version, to_version, applied_at, actor, profile_digest, summary_json
           from convert.config_audit_log where workspace_id = $1`,
        [a],
      );
      expect(after.rows).toEqual(
        before.rows.map((row) => ({
          ...row,
          actor: "redacted",
          profile_digest: "redacted",
          summary_json: { redacted: true },
        })),
      );
      const untouched = await db.pool.query(
        "select actor, profile_digest from convert.config_audit_log where workspace_id = $1",
        [b],
      );
      expect(untouched.rows).toEqual([
        { actor: "merchant-operator", profile_digest: "sha256:merchant-digest" },
      ]);
      for (const sql of [
        "update convert.config_audit_log set actor = 'x'",
        "delete from convert.config_audit_log",
      ]) {
        await expect(
          withTenantTransaction(db.pool, a, (client) => client.query(sql)),
        ).rejects.toMatchObject({ code: "42501" });
      }
    });
  });

  describe("L-3: narrow shop ownership check for tenant-scoped config writes", () => {
    const connect = (tenantId: string, shopDomain: string) =>
      withTenantTransaction(db.pool, tenantId, (client) =>
        client.query(
          `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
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
        "update convert.tenants set status = 'uninstalled' where workspace_id = $1",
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

describe("migration 0015 role contract (L-3)", () => {
  const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
  const LOOKUPS = [
    "convert.resolve_active_shopify_tenant(text)",
    "convert.is_shopify_shop_claimed_by_other_tenant(uuid,text)",
  ];
  const CUTOVER_ROUTINES = [
    ...LOOKUPS,
    "convert.redact_tenant_order_receipts(uuid)",
    "convert.link_post_purchase_orders(uuid,text[],text[])",
    "convert.purge_expired_post_purchase_rows(timestamptz,integer)",
    "convert.purge_expired_survey_answers(integer)",
    "convert.redact_tenant_shop_data(uuid)",
    "convert.redact_customer_orders(uuid,text[])",
    "convert.mark_snapshot_changed()",
    "convert.notify_snapshot_changed()",
    "convert.sync_experiment_exposures_rollup_ins()",
    "convert.sync_experiment_exposures_rollup_upd()",
    "convert.sync_experiment_exposures_rollup_del()",
  ];
  let admin: pg.Client;
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: inject("pgAdminUrl") });
    // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
    admin.on("error", () => {});
    await admin.connect();
  });

  afterAll(async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup().catch(() => {});
    await admin.end();
  });

  function urlFor(database: string, user?: { name: string; password: string }): string {
    const url = new URL(inject("pgAdminUrl"));
    url.pathname = `/${database}`;
    if (user) {
      url.username = user.name;
      url.password = user.password;
    }
    return url.toString();
  }

  /** A login role with the given attributes that owns a new, empty database. */
  async function roleWithDatabase(attributes: string) {
    const suffix = randomBytes(5).toString("hex");
    const user = { name: `mig_${suffix}`, password: randomBytes(12).toString("hex") };
    const database = `s4_role_${suffix}`;
    await admin.query(
      `create role ${user.name} login nosuperuser ${attributes} password '${user.password}'`,
    );
    await admin.query(`create database ${database} owner ${user.name}`);
    const asRole = new TestPool({ connectionString: urlFor(database, user), max: 1 });
    const asAdmin = new TestPool({ connectionString: urlFor(database), max: 2 });
    cleanups.push(async () => {
      await asRole.end();
      await asAdmin.end();
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.query(`drop role if exists ${user.name}`);
    });
    return { user, database, asRole, asAdmin };
  }

  /** Migrations before `bound` only, as an existing deployment has them before an upgrade. */
  function migrationsBefore(bound: string): string {
    const dir = mkdtempSync(join(tmpdir(), `convert-pre-${bound}-`));
    for (const file of readdirSync(MIGRATIONS)) {
      if (file.endsWith(".sql") && file < bound)
        copyFileSync(join(MIGRATIONS, file), join(dir, file));
    }
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  const migrationsBefore0015 = () => migrationsBefore("0015");
  // 0016 has its own role contract (post-purchase-retention.test.ts); these upgrades stop at 0015.
  const migrationsThrough0015 = () => migrationsBefore("0016");

  async function owners(pool: pg.Pool): Promise<string[]> {
    const res = await pool.query<{ owner: string }>(
      `select distinct proowner::regrole::text as owner from pg_proc where oid = any($1::regprocedure[])`,
      [LOOKUPS],
    );
    return res.rows.map((r) => r.owner);
  }

  /** Both lookups answer through FORCE RLS as their callers: convert_shop_lookup and convert_app. */
  async function exerciseLookups(
    asAdmin: pg.Pool,
    seed: typeof seedLegacyTenant = provisionTenant,
  ): Promise<void> {
    const domain = `shop-${randomUUID().slice(0, 8)}.myshopify.com`;
    const { tenantId: owner } = await seed(asAdmin, {
      tenantKey: `shop:shopify:shopify:${randomUUID()}`,
      host: "shopify",
      deployment: "shopify",
    });
    const { tenantId: other } = await seed(asAdmin, {
      tenantKey: `shop:shopify:shopify:${randomUUID()}`,
      host: "shopify",
      deployment: "shopify",
    });
    await withLegacyTenantTransaction(asAdmin, owner, (client) =>
      client.query(
        `insert into convert.host_connections (tenant_id, host, deployment, shop_domain, api_version, status)
         values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')`,
        [owner, domain],
      ),
    );
    const client = await asAdmin.connect();
    try {
      await client.query("begin; set local role convert_shop_lookup");
      const resolved = await client.query<{ id: string | null }>(
        "select convert.resolve_active_shopify_tenant($1) as id",
        [domain.toUpperCase()],
      );
      expect(resolved.rows).toEqual([{ id: owner }]);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
    const claimed = await withLegacyTenantTransaction(
      asAdmin,
      other,
      async (tx) =>
        (
          await tx.query<{ taken: boolean }>(
            "select convert.is_shopify_shop_claimed_by_other_tenant($1, $2) as taken",
            [other, domain],
          )
        ).rows[0]!.taken,
    );
    expect(claimed).toBe(true);
  }

  async function cutoverRoutines(pool: pg.Pool) {
    const res = await pool.query<{ name: string; metadata: object; body: string }>(
      `select p.proname as name, p.prosrc as body,
              jsonb_build_object(
                'proc', to_jsonb(p) - 'prosrc',
                'app', has_function_privilege('convert_app', p.oid, 'EXECUTE'),
                'lookup', has_function_privilege('convert_shop_lookup', p.oid, 'EXECUTE'),
                'worker', has_function_privilege('convert_workflow_worker', p.oid, 'EXECUTE')
              ) as metadata
         from pg_proc p where p.oid = any($1::regprocedure[]) order by p.proname`,
      [CUTOVER_ROUTINES],
    );
    expect(res.rows).toHaveLength(13);
    return res.rows;
  }

  async function replaceRoutines(
    migrator: pg.Pool,
    asAdmin: pg.Pool,
    before: Awaited<ReturnType<typeof cutoverRoutines>>,
  ) {
    expect((await migrate(migrator, migrationsBefore("0027"))).applied).toEqual([
      "0026_cutover_workspace_id.sql",
    ]);
    const after = await cutoverRoutines(asAdmin);
    expect(after.map(({ metadata }) => metadata)).toEqual(before.map(({ metadata }) => metadata));
    for (const [i, { name, body }] of after.entries()) {
      expect(body, name).not.toBe(before[i]!.body);
      expect(body, name).toContain("workspace_id");
    }
  }

  async function exerciseCutover(migrator: pg.Pool, asAdmin = migrator) {
    await migrate(migrator, migrationsBefore("0026"));
    await replaceRoutines(migrator, asAdmin, await cutoverRoutines(asAdmin));
  }

  it("as SUPERUSER hands both lookups to convert_shop_lookup_owner, and they answer", async () => {
    const database = `s4_super_${randomBytes(5).toString("hex")}`;
    await admin.query(`create database ${database}`);
    const pool = new TestPool({ connectionString: urlFor(database), max: 2 });
    cleanups.push(async () => {
      await pool.end();
      await admin.query(`drop database if exists ${database} with (force)`);
    });
    await exerciseCutover(pool);
    expect(await owners(pool)).toEqual(["convert_shop_lookup_owner"]);
    await exerciseLookups(pool);
  });

  it("as a NOSUPERUSER BYPASSRLS managed role keeps both lookups, and they answer through FORCE RLS", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    await exerciseCutover(asRole, asAdmin);
    expect(await owners(asAdmin)).toEqual([user.name]);
    await exerciseLookups(asAdmin);
  });

  it("rolls back the cutover without SET on a delegated owner, then replaces in place with SET only", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    await admin.query(
      `grant convert_shop_lookup_owner, convert_retention_owner to ${user.name}
         with inherit false, set true`,
    );
    await migrate(asRole, migrationsBefore("0026"));
    expect(await owners(asAdmin)).toEqual(["convert_shop_lookup_owner"]);
    const ownerGrants = () =>
      asAdmin.query(`
        select rolname, has_schema_privilege(rolname, 'convert', 'CREATE') as can_create
          from pg_roles where rolname in ('convert_shop_lookup_owner', 'convert_retention_owner')
         order by rolname
      `);
    const grants = (await ownerGrants()).rows;
    expect(grants).toEqual([
      { rolname: "convert_retention_owner", can_create: false },
      { rolname: "convert_shop_lookup_owner", can_create: false },
    ]);
    const before = await cutoverRoutines(asAdmin);
    await admin.query(`grant convert_retention_owner to ${user.name} with set false`);
    await expect(migrate(asRole, migrationsBefore("0027"))).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("convert_retention_owner"),
    });
    expect(await cutoverRoutines(asAdmin)).toEqual(before);
    expect((await ownerGrants()).rows).toEqual(grants);
    expect(
      (
        await asAdmin.query(
          "select name from public.convert_schema_migrations where name like '0026%'",
        )
      ).rows,
    ).toEqual([]);

    await admin.query(`grant convert_retention_owner to ${user.name} with set true`);
    await replaceRoutines(asRole, asAdmin, before);
    expect((await ownerGrants()).rows).toEqual(grants);
    await exerciseLookups(asAdmin);
  });

  it("refuses a member of convert_shop_lookup_owner WITH SET FALSE, and hands the lookups over WITH SET TRUE", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    await migrate(asRole, migrationsBefore0015());
    await admin.query(`alter role ${user.name} nobypassrls`);
    await admin.query(
      `do $$ begin
         if not exists (select 1 from pg_roles where rolname = 'convert_shop_lookup_owner') then
           create role convert_shop_lookup_owner nologin nosuperuser bypassrls noreplication;
         end if;
       end $$`,
    );
    // Membership that inherits privileges but cannot SET ROLE, so ALTER ... OWNER TO would fail.
    await admin.query(
      `grant convert_shop_lookup_owner to ${user.name} with inherit true, set false`,
    );
    await expect(migrate(asRole, migrationsThrough0015())).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("hold SET on a BYPASSRLS convert_shop_lookup_owner"),
    });
    const recorded = await asAdmin.query(
      "select count(*)::int as n from public.convert_schema_migrations where name like '0015%'",
    );
    expect(recorded.rows).toEqual([{ n: 0 }]);

    await admin.query(`grant convert_shop_lookup_owner to ${user.name} with set true`);
    expect((await migrate(asRole, migrationsThrough0015())).applied).toEqual([
      "0015_security_wave_s4.sql",
    ]);
    expect(await owners(asAdmin)).toEqual(["convert_shop_lookup_owner"]);
    await exerciseLookups(asAdmin, seedLegacyTenant);
  });

  it("refuses with 42501 a role with neither BYPASSRLS nor convert_shop_lookup_owner, then upgrades as its member", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    await migrate(asRole, migrationsBefore0015());
    await admin.query(`alter role ${user.name} nobypassrls`);
    await expect(migrate(asRole, migrationsThrough0015())).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("0015_security_wave_s4: the migration role must be"),
    });
    // Nothing of 0015 remains: it ran in one transaction.
    const partial = await asAdmin.query(
      `select (select count(*)::int from public.convert_schema_migrations where name like '0015%') as recorded,
              (select count(*)::int from information_schema.columns
                where table_schema = 'convert' and table_name = 'post_purchase_funnel_state'
                  and column_name = 'order_id') as columns`,
    );
    expect(partial.rows).toEqual([{ recorded: 0, columns: 0 }]);

    // A pre-provisioned NOLOGIN BYPASSRLS owner the migration role is a member of.
    await admin.query(`grant convert_shop_lookup_owner to ${user.name}`);
    expect((await migrate(asRole, migrationsThrough0015())).applied).toEqual([
      "0015_security_wave_s4.sql",
    ]);
    expect(await owners(asAdmin)).toEqual(["convert_shop_lookup_owner"]);
    const schema = await asAdmin.query<{ create: boolean }>(
      "select has_schema_privilege('convert_shop_lookup_owner', 'convert', 'CREATE') as create",
    );
    expect(schema.rows).toEqual([{ create: false }]);
    await exerciseLookups(asAdmin, seedLegacyTenant);
  });
});
