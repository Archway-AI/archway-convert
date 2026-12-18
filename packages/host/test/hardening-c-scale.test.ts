import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import { Secret } from "@archwayai/host-kit";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  bumpTenantOrderCounter,
  computeNextCopurchaseRefreshAtOrder,
  consumeOrderCreated,
  ensureWorkflowSchema,
  rebuildCopurchaseMatrix,
  refreshExperimentLift,
  registerConvertWorkflows,
  runDeferredCopurchaseRefresh,
  startExportSurveyResponses,
  type OrderCreated,
  type SurveyExportRow,
} from "../src/index.ts";
import { createInMemoryHostPort } from "../src/testing.ts";
import { provisionPilotTenant } from "./support/pg.ts";

const SUBJECT_KEY = new Secret("subject-hash-key-for-tests-0123456789");
const P = (n: string): string => `gid://shopify/Product/${n}`;
const V = (n: string): string => `gid://shopify/ProductVariant/${n}`;
const NOW = new Date();

function order(id: string, products: string[]): OrderCreated {
  return {
    orderId: `gid://shopify/Order/${id}`,
    cartToken: undefined,
    subtotalCents: 1000,
    currencyCode: "USD",
    orderedAt: NOW,
    lines: products.map((p) => ({ productId: P(p), variantId: V(p.toLowerCase()), quantity: 1 })),
    checkoutExperiments: {},
  };
}

describe("computeNextCopurchaseRefreshAtOrder", () => {
  it("refreshes every order through 100, then every max(100, floor(N / 100)) orders", () => {
    expect(computeNextCopurchaseRefreshAtOrder(0)).toBe(1);
    expect(computeNextCopurchaseRefreshAtOrder(99)).toBe(100);
    expect(computeNextCopurchaseRefreshAtOrder(100)).toBe(200);
    expect(computeNextCopurchaseRefreshAtOrder(9_999)).toBe(10_099);
    expect(computeNextCopurchaseRefreshAtOrder(10_000)).toBe(10_100);
    expect(computeNextCopurchaseRefreshAtOrder(250_000)).toBe(252_500);
  });

  it("triggers at 10,000 and not again until 10,100: no refresh storm in between", () => {
    let next = 100;
    const refreshedAt: number[] = [];
    for (let n = 1; n <= 10_200; n++) {
      if (n >= next) {
        refreshedAt.push(n);
        next = computeNextCopurchaseRefreshAtOrder(n);
      }
    }
    expect(refreshedAt).toContain(10_000);
    expect(refreshedAt.filter((n) => n > 10_000 && n < 10_100)).toEqual([]);
    expect(refreshedAt.filter((n) => n >= 10_000)).toEqual([10_000, 10_100]);
    // Roughly 1% growth between refreshes at scale: far fewer than one per order.
    expect(refreshedAt.length).toBeLessThan(120);
  });
});

describe("tenant order counter, deferred refresh and batched lift on PostgreSQL 18", () => {
  let db: TestDb;
  let tenant2: string;
  const hostPort = createInMemoryHostPort();
  const deps = (extra: object = {}): Parameters<typeof consumeOrderCreated>[0] => ({
    pool: db.pool,
    hostPort,
    subjectHashKey: SUBJECT_KEY,
    ...extra,
  });

  beforeAll(async () => {
    db = await createTestDb(8);
    tenant2 = (await provisionPilotTenant(db.pool, "5002")).tenantId;
  });
  afterAll(async () => {
    await db.drop();
  });

  const counter = async (tenantId: string) =>
    (
      await db.pool.query<{ order_count: string; next: string }>(
        "select order_count::text, next_copurchase_refresh_at_order::text as next from convert.tenant_order_counters where tenant_id = $1",
        [tenantId],
      )
    ).rows[0];

  it("bumps the counter atomically, crossing exactly one threshold per refresh interval", async () => {
    const seen = await withTenantTransaction(db.pool, tenant2, async (client) => {
      await client.query(
        `insert into convert.tenant_order_counters (tenant_id, order_count, next_copurchase_refresh_at_order)
         values ($1, 9999, 10000)
         on conflict (tenant_id) do update set order_count = 9999, next_copurchase_refresh_at_order = 10000`,
        [tenant2],
      );
      const bumps = [];
      for (let i = 0; i < 101; i++) bumps.push(await bumpTenantOrderCounter(client, tenant2));
      return bumps;
    });
    expect(seen[0]).toEqual({ orderCount: 10_000, needsFullRefresh: true });
    expect(seen.slice(1, 100).some((b) => b.needsFullRefresh)).toBe(false);
    expect(seen[100]).toEqual({ orderCount: 10_100, needsFullRefresh: true });
    expect(await counter(tenant2)).toEqual({ order_count: "10100", next: "10201" });
  });

  it("counts concurrent orders of one tenant without losing or duplicating a count", async () => {
    const t = (await provisionPilotTenant(db.pool, "5003")).tenantId;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        consumeOrderCreated(deps(), t, order(`c${i}`, ["A", "B"])),
      ),
    );
    expect(results.every((r) => r.status === "processed")).toBe(true);
    expect(await counter(t)).toMatchObject({ order_count: "12" });
    // A retried delivery is a duplicate and never counts twice.
    expect((await consumeOrderCreated(deps(), t, order("c0", ["A", "B"]))).status).toBe(
      "duplicate",
    );
    expect(await counter(t)).toMatchObject({ order_count: "12" });
  });

  const lifts = async (tenantId: string) =>
    withTenantTransaction(db.pool, tenantId, async (client) => {
      const res = await client.query<{ source_product_id: string; lift: number; updated: string }>(
        "select source_product_id, lift, updated_at::text as updated from convert.copurchase_edges order by source_product_id, target_variant_id",
      );
      return new Map(res.rows.map((r) => [r.source_product_id, r]));
    });

  it("past 100 orders, defers the full refresh, runs it after commit, and keeps the order transaction short", async () => {
    const t = (await provisionPilotTenant(db.pool, "5004")).tenantId;
    await consumeOrderCreated(deps(), t, order("d1", ["A", "B"]));
    await consumeOrderCreated(deps(), t, order("d2", ["C", "D"]));
    const before = await lifts(t);
    await db.pool.query(
      "update convert.tenant_order_counters set order_count = 199, next_copurchase_refresh_at_order = 200 where tenant_id = $1",
      [t],
    );

    const scheduled: Array<{ tenantId: string; orderCount: number; receiptCommitted: boolean }> =
      [];
    let release!: () => void;
    const hang = new Promise<void>((resolve) => (release = resolve));
    const result = await consumeOrderCreated(
      deps({
        // Never resolves: the delivery must not wait for the background refresh.
        scheduleCopurchaseRefresh: async (tenantId: string, orderCount: number) => {
          const receipt = await db.pool.query(
            "select 1 from convert.order_receipts where tenant_id = $1 and order_id = $2",
            [tenantId, "gid://shopify/Order/d3"],
          );
          scheduled.push({ tenantId, orderCount, receiptCommitted: receipt.rowCount === 1 });
          await hang;
        },
      }),
      t,
      order("d3", ["A", "B"]),
    );
    expect(result.status).toBe("processed");
    await expect.poll(() => scheduled.length).toBe(1);
    expect(scheduled[0]).toEqual({ tenantId: t, orderCount: 200, receiptCommitted: true });

    // The untouched C -> D edge was not rewritten by the order transaction.
    const during = await lifts(t);
    expect(during.get(P("C"))).toEqual(before.get(P("C")));
    expect(during.get(P("C"))?.lift).toBeCloseTo(2, 10);

    await runDeferredCopurchaseRefresh(db.pool, t);
    // The refresh also reconciles the fabricated 199-order counter to the 3 real receipts: lift = 1 * 3 / (1 * 1).
    expect((await lifts(t)).get(P("C"))?.lift).toBeCloseTo(3, 10);
    expect(await counter(t)).toMatchObject({ order_count: "3" });
    release();
  });

  it("a deferred refresh of an uninstalled tenant leaves its deleted counter empty", async () => {
    const t = (await provisionPilotTenant(db.pool, "5099")).tenantId;
    await consumeOrderCreated(deps(), t, order("g1", ["A", "B"]));
    expect(await counter(t)).toBeDefined();
    await db.pool.query("update convert.tenants set status = 'uninstalled' where tenant_id = $1", [
      t,
    ]);
    await db.pool.query("delete from convert.tenant_order_counters where tenant_id = $1", [t]);
    await runDeferredCopurchaseRefresh(db.pool, t);
    const rows = await db.pool.query(
      "select 1 from convert.tenant_order_counters where tenant_id = $1",
      [t],
    );
    expect(rows.rowCount).toBe(0);
  });

  it("a failing scheduler never turns a committed order into a retry", async () => {
    const t = (await provisionPilotTenant(db.pool, "5005")).tenantId;
    await consumeOrderCreated(deps(), t, order("e1", ["A", "B"]));
    for (const scheduleCopurchaseRefresh of [
      () => {
        throw new Error("sync boom");
      },
      () => Promise.reject(new Error("async boom")),
    ]) {
      await db.pool.query(
        "update convert.tenant_order_counters set order_count = order_count + 199, next_copurchase_refresh_at_order = order_count + 200 where tenant_id = $1",
        [t],
      );
      const id = `e${Math.random().toString(16).slice(2, 8)}`;
      const result = await consumeOrderCreated(
        deps({ scheduleCopurchaseRefresh }),
        t,
        order(id, ["A", "B"]),
      );
      expect(result.status).toBe("processed");
    }
  });

  it("without a scheduler, a due refresh runs inline and refreshes untouched edges", async () => {
    const t = (await provisionPilotTenant(db.pool, "5006")).tenantId;
    await consumeOrderCreated(deps(), t, order("f1", ["A", "B"]));
    await consumeOrderCreated(deps(), t, order("f2", ["C", "D"]));
    await db.pool.query(
      "update convert.tenant_order_counters set order_count = 199, next_copurchase_refresh_at_order = 200 where tenant_id = $1",
      [t],
    );
    await consumeOrderCreated(deps(), t, order("f3", ["A", "B"]));
    expect((await lifts(t)).get(P("C"))?.lift).toBeCloseTo(200, 10);
    expect(await counter(t)).toEqual({ order_count: "200", next: "300" });
  });

  it("does not full-refresh between thresholds: the order transaction rewrites only touched edges", async () => {
    const t = (await provisionPilotTenant(db.pool, "5007")).tenantId;
    await consumeOrderCreated(deps(), t, order("g1", ["A", "B"]));
    await consumeOrderCreated(deps(), t, order("g2", ["C", "D"]));
    await db.pool.query(
      "update convert.tenant_order_counters set order_count = 150, next_copurchase_refresh_at_order = 200 where tenant_id = $1",
      [t],
    );
    const before = await lifts(t);
    await consumeOrderCreated(deps(), t, order("g3", ["A", "B"]));
    const after = await lifts(t);
    expect(after.get(P("C"))).toEqual(before.get(P("C")));
    expect(after.get(P("A"))?.updated).not.toBe(before.get(P("A"))?.updated);
    expect(await counter(t)).toEqual({ order_count: "151", next: "200" });
  });

  it("rebuild resyncs the counter from the receipts", async () => {
    const t = (await provisionPilotTenant(db.pool, "5008")).tenantId;
    await consumeOrderCreated(deps(), t, order("h1", ["A", "B"]));
    await consumeOrderCreated(deps(), t, order("h2", ["A", "C"]));
    await db.pool.query(
      "update convert.tenant_order_counters set order_count = 999, next_copurchase_refresh_at_order = 5 where tenant_id = $1",
      [t],
    );
    await withTenantTransaction(db.pool, t, (client) => rebuildCopurchaseMatrix(client, t));
    expect(await counter(t)).toEqual({ order_count: "2", next: "3" });
  });

  it("seeds a missing counter from the receipts instead of restarting at 1, keeping support exact", async () => {
    const t = (await provisionPilotTenant(db.pool, "5101")).tenantId;
    for (let i = 1; i <= 5; i++) await consumeOrderCreated(deps(), t, order(`m${i}`, ["A", "B"]));
    expect(await counter(t)).toMatchObject({ order_count: "5" });
    await db.pool.query("delete from convert.tenant_order_counters where tenant_id = $1", [t]);
    await consumeOrderCreated(deps(), t, order("m6", ["A", "C"]));
    expect(await counter(t)).toMatchObject({ order_count: "6" });
    // A->B co-occurred in 5 of the 6 orders: the exact support read back from the counter.
    const support = await withTenantTransaction(db.pool, t, async (client) => {
      const res = await client.query<{ support: number }>(
        `select least(1::float8, e.cooccurrence_count::float8 / tc.order_count::float8) as support
           from convert.copurchase_edges e
           join convert.tenant_order_counters tc on tc.tenant_id = e.tenant_id
          where e.source_product_id = $1 and e.target_variant_id = $2`,
        [P("A"), V("b")],
      );
      return res.rows[0]?.support;
    });
    expect(support).toBeCloseTo(5 / 6, 10);
    expect((await consumeOrderCreated(deps(), t, order("m7", ["A", "B"]))).status).toBe(
      "processed",
    );
    expect(await counter(t)).toMatchObject({ order_count: "7" });
  });

  it("a scheduled deferred refresh reconciles a stale counter to the exact receipt count", async () => {
    const t = (await provisionPilotTenant(db.pool, "5102")).tenantId;
    for (let i = 1; i <= 5; i++) await consumeOrderCreated(deps(), t, order(`s${i}`, ["A", "B"]));
    await db.pool.query(
      "update convert.tenant_order_counters set order_count = 999 where tenant_id = $1",
      [t],
    );
    await runDeferredCopurchaseRefresh(db.pool, t);
    expect(await counter(t)).toEqual({ order_count: "5", next: "6" });
    // A lost counter row is recreated too.
    await db.pool.query("delete from convert.tenant_order_counters where tenant_id = $1", [t]);
    await runDeferredCopurchaseRefresh(db.pool, t);
    expect(await counter(t)).toMatchObject({ order_count: "5" });
  });

  describe("refreshExperimentLift", () => {
    it("updates 4 treatment variants over 2 surfaces/slots exactly, in a constant number of statements", async () => {
      const t = (await provisionPilotTenant(db.pool, "5009")).tenantId;
      const date = "2026-03-04";
      await withTenantTransaction(db.pool, t, async (client) => {
        await client.query(
          `insert into convert.experiment_exposures
             (tenant_id, experiment_key, variant_key, subject_token_hash, slot, is_holdout)
           values ($1, 'lift_exp', 'ctl', 'sub1', 's1', true)`,
          [t],
        );
        const rows: Array<[string, string, string, number, number, string]> = [
          // surface, slot, variant, impressions, revenue, currency
          ["checkout", "s1", "ctl", 100, 10_000, "USD"],
          ["thank_you", "s2", "ctl", 100, 20_000, "USD"],
          ["checkout", "s1", "t1", 50, 9_000, "USD"],
          ["checkout", "s1", "t2", 20, 3_000, "USD"],
          ["thank_you", "s2", "t3", 40, 8_000, "USD"],
          ["thank_you", "s2", "t4", 10, 0, "USD"],
          ["checkout", "s1", "t1", 50, 7_777, "EUR"],
        ];
        for (const [surface, slot, variant, imp, revenue, currency] of rows) {
          await client.query(
            `insert into convert.events_rollup_daily
               (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code,
                impressions, attributed_revenue_cents)
             values ($1, $2, $3, $4, '', 'lift_exp', $5, $6, $7, $8)`,
            [t, date, surface, slot, variant, currency, imp, revenue],
          );
        }
      });

      const statements: string[] = [];
      await withTenantTransaction(db.pool, t, async (client) => {
        const counting = new Proxy(client, {
          get(target, prop, receiver) {
            if (prop === "query") {
              return (...args: unknown[]) => {
                statements.push(String(args[0]));
                return (target.query as (...a: unknown[]) => unknown)(...args);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        }) as DbClient;
        await refreshExperimentLift(counting, t, {
          rollupDate: date,
          experimentKey: "lift_exp",
          currencyCode: "USD",
        });
      });
      expect(statements.length).toBeLessThanOrEqual(3);

      const res = await withTenantTransaction(db.pool, t, (client) =>
        client.query<{ variant_key: string; currency_code: string; inc: string }>(
          `select variant_key, currency_code, incremental_revenue_cents::text as inc
           from convert.events_rollup_daily where experiment_key = 'lift_exp'
           order by currency_code, variant_key`,
        ),
      );
      // Holdout baseline: 30,000 revenue / 200 impressions = 150 per impression.
      expect(res.rows).toEqual([
        { variant_key: "t1", currency_code: "EUR", inc: "0" },
        { variant_key: "ctl", currency_code: "USD", inc: "0" },
        { variant_key: "ctl", currency_code: "USD", inc: "0" },
        { variant_key: "t1", currency_code: "USD", inc: "1500" },
        { variant_key: "t2", currency_code: "USD", inc: "0" },
        { variant_key: "t3", currency_code: "USD", inc: "2000" },
        { variant_key: "t4", currency_code: "USD", inc: "-1500" },
      ]);
    });

    it("skips the UPDATE entirely when the day has no rows", async () => {
      const t = (await provisionPilotTenant(db.pool, "5010")).tenantId;
      const statements: string[] = [];
      await withTenantTransaction(db.pool, t, async (client) => {
        const counting = new Proxy(client, {
          get(target, prop, receiver) {
            if (prop === "query") {
              return (...args: unknown[]) => {
                statements.push(String(args[0]));
                return (target.query as (...a: unknown[]) => unknown)(...args);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        }) as DbClient;
        await refreshExperimentLift(counting, t, {
          rollupDate: "2026-03-05",
          experimentKey: "none",
          currencyCode: "USD",
        });
      });
      expect(statements).toHaveLength(2);
      expect(statements.some((s) => /^\s*update/i.test(s))).toBe(false);
    });
  });

  describe("survey export keyset pagination", () => {
    it("exports every row exactly once, in order, across pages even when submitted_at ties", async () => {
      const t = (await provisionPilotTenant(db.pool, "5011")).tenantId;
      await ensureWorkflowSchema(db.pool);
      const exported: SurveyExportRow[][] = [];
      const runner = new PostgresWorkflowRunner({ sql: db.pool });
      registerConvertWorkflows(runner, {
        pool: db.pool,
        surveyExportSink: async (input) => {
          exported.push([...input.rows]);
          return { exportRef: "exp" };
        },
      });
      await withTenantTransaction(db.pool, t, (client) =>
        client.query(
          `insert into convert.survey_responses
             (tenant_id, survey_key, order_id, selected_option_key, submitted_at)
           select $1, 'srv_big', 'o' || lpad(g::text, 6, '0'), 'a',
                  timestamptz '2026-01-01 00:00:00+00' + ((g / 3) * interval '1 microsecond')
           from generate_series(1, 12007) g`,
          [t],
        ),
      );
      const started = await startExportSurveyResponses(runner, {
        tenantId: t,
        surveyKey: "srv_big",
        exportId: "export_big",
      });
      await runner.runUntilIdle("test-worker");
      const run = await runner.getRun(started.runId);
      expect(run?.status).toBe("completed");
      expect(run?.output).toMatchObject({ exported: 12_007 });
      const rows = exported[0]!;
      expect(new Set(rows.map((r) => r.orderId)).size).toBe(12_007);
      const sorted = rows.toSorted(
        (a, b) => a.submittedAt.localeCompare(b.submittedAt) || (a.orderId < b.orderId ? -1 : 1),
      );
      expect(rows.map((r) => r.orderId)).toEqual(sorted.map((r) => r.orderId));
    }, 60_000);
  });
});
