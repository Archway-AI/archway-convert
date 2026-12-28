import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { computeExposureHash } from "@archwayai/convert-rules-engine";
import { createWebhookReceiver, parseTenantKey, Secret } from "@archwayai/host-kit";
import { createFakeWorld } from "@archwayai/host-kit/testing";
import type { QueryResult } from "pg";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  backgroundCopurchaseRefresh,
  consumeOrderCreated,
  createConvertCustomerRedactHandler,
  createOrdersCreateTopicHandler,
  hashCartToken,
  normalizeOrderId,
  OrderPayloadError,
  MAX_COPURCHASE_PRODUCTS,
  MAX_ORDER_NOTE_ATTRIBUTES,
  parseOrderWebhook,
  rebuildCopurchaseMatrix,
  recordExposure,
  type OrderCreated,
} from "../src/index.ts";
import { createInMemoryHostPort } from "../src/testing.ts";
import { provisionPilotTenant } from "./support/pg.ts";

const SUBJECT_KEY = new Secret("subject-hash-key-for-tests-0123456789");
const EXPERIMENT = "exp_thank_you_monetize_v1";
const P = (n: string): string => `gid://shopify/Product/${n}`;
const V = (n: string): string => `gid://shopify/ProductVariant/${n}`;
const NOW = new Date();
const TODAY = NOW.toISOString().slice(0, 10);

interface ReceiptStatement {
  shape: "scalar" | "batch";
  arbiter: string | undefined;
  submitted: string[];
  inserted: string[];
}

interface OrderTransaction {
  pid: number;
  receipt?: ReceiptStatement;
  outcome?: string;
  errors: string[];
  scope?: { workspace: string | null; legacy: string | null; emitted: string[] };
}

function observeOrderWriter(
  pool: TestDb["pool"],
  options: {
    mode?: "canonical" | "dual" | "legacy";
    afterBegin?: (transaction: OrderTransaction) => Promise<void>;
    beforeCommit?: (transaction: OrderTransaction) => Promise<void>;
    afterCommit?: (transaction: OrderTransaction) => Promise<void>;
    failBatch?: boolean;
  } = {},
) {
  const transactions: OrderTransaction[] = [];
  const writerPool = Object.assign(Object.create(pool) as TestDb["pool"], {
    async connect() {
      const client = await pool.connect();
      const query = client.query.bind(client);
      const run = query as (...args: unknown[]) => Promise<QueryResult<{ order_id: string }>>;
      const pid = (await query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
      const transaction: OrderTransaction = { pid, errors: [] };
      transactions.push(transaction);
      return Object.assign(Object.create(client) as typeof client, {
        query: (async (...args: unknown[]) => {
          if (typeof args[0] !== "string") return run(...args);
          const sql = args[0].replace(
            /set_config\('app\.workspace_id', '([^']+)', true\)/,
            (setting, tenantId: string) =>
              options.mode === "legacy"
                ? `set_config('app.current_tenant_id', '${tenantId}', true)`
                : options.mode === "dual"
                  ? `${setting}, set_config('app.current_tenant_id', '${tenantId}', true)`
                  : setting,
          );
          args[0] = sql;
          try {
            if (sql === "commit") {
              await options.beforeCommit?.(transaction);
              if (options.failBatch && transaction.receipt?.shape === "batch") {
                // Fail after PostgreSQL accepted the receipt insert, so SQL success alone cannot pass.
                await query("select 1 / 0");
              }
            }
            const result = await run(...args);
            const emitted = [
              ...sql.matchAll(/set_config\('(app\.(?:workspace_id|current_tenant_id))'/g),
            ].map((match) => match[1]!);
            if (emitted.length) {
              const scope = await query<{ workspace: string | null; legacy: string | null }>(
                `select nullif(current_setting('app.workspace_id', true), '') as workspace,
                        nullif(current_setting('app.current_tenant_id', true), '') as legacy`,
              );
              transaction.scope = { ...scope.rows[0]!, emitted };
            }
            if (sql.startsWith("begin")) await options.afterBegin?.(transaction);
            if (sql.includes("insert into convert.order_receipts")) {
              const batch = sql.includes("from unnest");
              const submitted = (args[1] as [unknown, string | string[]])[1];
              transaction.receipt = {
                shape: batch ? "batch" : "scalar",
                arbiter: /on conflict \((\w+), order_id\)/.exec(sql)?.[1],
                submitted: Array.isArray(submitted) ? [...submitted] : [submitted],
                inserted: result.rows.map(({ order_id }) => order_id),
              };
            }
            if (sql === "commit" || sql === "rollback") transaction.outcome = result.command;
            if (sql === "commit") await options.afterCommit?.(transaction);
            return result;
          } catch (error) {
            transaction.errors.push((error as { code?: string }).code ?? String(error));
            throw error;
          }
        }) as typeof client.query,
        release: client.release.bind(client),
      });
    },
  });
  return { pool: writerPool, transactions };
}

function expectCommittedReceipts(
  transactions: OrderTransaction[],
  shapes: Array<ReceiptStatement["shape"] | undefined>,
): void {
  expect(transactions.map(({ errors }) => errors)).toEqual(shapes.map(() => []));
  expect(transactions.map(({ outcome }) => outcome)).toEqual(shapes.map(() => "COMMIT"));
  expect(transactions.map(({ receipt }) => receipt?.shape)).toEqual(shapes);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function orderTransactionGate() {
  const entered = deferred<number>();
  const released = deferred<void>();
  return {
    async pause({ pid }: OrderTransaction) {
      entered.resolve(pid);
      await released.promise;
    },
    wait: (finished: Promise<unknown>) =>
      Promise.race([
        entered.promise,
        finished.then(() => {
          throw new Error("Order transaction completed before reaching the gate");
        }),
      ]),
    release: released.resolve,
  };
}

function order(partial: Partial<OrderCreated> & Pick<OrderCreated, "orderId">): OrderCreated {
  return {
    cartToken: undefined,
    subtotalCents: 5000,
    currencyCode: "USD",
    orderedAt: NOW,
    lines: [],
    checkoutExperiments: {},
    ...partial,
  };
}

interface EdgeRow {
  source_product_id: string;
  target_product_id: string;
  target_variant_id: string;
  cooccurrence_count: number;
  support: number;
  confidence: number;
  lift: number;
}

async function readEdges(db: TestDb, tenantId: string): Promise<EdgeRow[]> {
  return withTenantTransaction(db.pool, tenantId, async (client) => {
    const res = await client.query<EdgeRow>(
      `select source_product_id, target_product_id, target_variant_id, cooccurrence_count,
              support, confidence, lift
       from convert.copurchase_edges
       order by source_product_id, target_variant_id`,
    );
    return res.rows;
  });
}

async function exposeCart(
  db: TestDb,
  tenantId: string,
  cartToken: string,
  variantKey: string,
  isHoldout: boolean,
  currencyCode = "USD",
): Promise<void> {
  await withTenantTransaction(db.pool, tenantId, async (client) => {
    await recordExposure(client, tenantId, {
      experimentKey: EXPERIMENT,
      experimentId: null,
      variantKey,
      isHoldout,
      exposureHash: computeExposureHash(SUBJECT_KEY.reveal(), tenantId, EXPERIMENT, cartToken),
      cartTokenHash: hashCartToken(SUBJECT_KEY, tenantId, cartToken),
      orderId: null,
      surface: "thank_you",
      slot: "thank_you_after_details",
      currencyCode,
      subtotalCents: 4000,
    });
  });
}

describe("orders/create consumer on PostgreSQL 18 with FORCE RLS", () => {
  let db: TestDb;
  let tenantA: string;
  let tenantB: string;
  const hostPort = createInMemoryHostPort();
  const deps = (): Parameters<typeof consumeOrderCreated>[0] => ({
    pool: db.pool,
    hostPort,
    subjectHashKey: SUBJECT_KEY,
  });

  beforeAll(async () => {
    db = await createTestDb();
    tenantA = (await provisionPilotTenant(db.pool, "1001")).tenantId;
    tenantB = (await provisionPilotTenant(db.pool, "1002")).tenantId;
  });

  afterAll(async () => {
    await db.drop();
  });

  it("builds the co-purchase graph with exact support, confidence, and lift", async () => {
    const r1 = await consumeOrderCreated(
      deps(),
      tenantA,
      order({
        orderId: "gid://shopify/Order/1",
        lines: [
          { productId: P("A"), variantId: V("a"), quantity: 2 },
          { productId: P("B"), variantId: V("b"), quantity: 1 },
          { productId: P("A"), variantId: V("a"), quantity: 1 },
        ],
      }),
    );
    expect(r1.status).toBe("processed");
    await consumeOrderCreated(
      deps(),
      tenantA,
      order({
        orderId: "gid://shopify/Order/2",
        lines: [
          { productId: P("A"), variantId: V("a"), quantity: 1 },
          { productId: P("B"), variantId: V("b2"), quantity: 1 },
          { productId: P("C"), variantId: V("c"), quantity: 1 },
        ],
      }),
    );
    await consumeOrderCreated(
      deps(),
      tenantA,
      order({
        orderId: "gid://shopify/Order/3",
        lines: [{ productId: P("A"), variantId: V("a"), quantity: 1 }],
      }),
    );

    const edges = await readEdges(db, tenantA);
    const byKey = new Map(edges.map((e) => [`${e.source_product_id}>${e.target_variant_id}`, e]));
    expect(edges).toHaveLength(7);
    expect(byKey.get(`${P("B")}>${V("a")}`)).toMatchObject({
      target_product_id: P("A"),
      cooccurrence_count: 2,
      support: 2 / 3,
      confidence: 1,
      lift: 1,
    });
    // Lift divides by the orders holding the target VARIANT: V(b) and V(b2) each appear in 1 of 3 orders.
    expect(byKey.get(`${P("A")}>${V("b")}`)).toMatchObject({
      cooccurrence_count: 1,
      confidence: 1 / 3,
      lift: 1,
    });
    expect(byKey.get(`${P("C")}>${V("b2")}`)).toMatchObject({
      cooccurrence_count: 1,
      support: 1 / 3,
      confidence: 1,
      lift: 3,
    });
    expect(byKey.has(`${P("A")}>${V("a")}`)).toBe(false);

    await withTenantTransaction(db.pool, tenantA, async (client) => {
      const counts = await client.query<{ variant_id: string; order_count: string }>(
        "select variant_id, order_count::text from convert.copurchase_variant_counts order by variant_id",
      );
      expect(counts.rows).toEqual([
        { variant_id: V("a"), order_count: "3" },
        { variant_id: V("b"), order_count: "1" },
        { variant_id: V("b2"), order_count: "1" },
        { variant_id: V("c"), order_count: "1" },
      ]);
    });
  });

  it("treats a duplicate webhook delivery as a no-op", async () => {
    const before = await readEdges(db, tenantA);
    const again = await consumeOrderCreated(
      deps(),
      tenantA,
      order({
        orderId: "gid://shopify/Order/2",
        lines: [
          { productId: P("A"), variantId: V("a"), quantity: 1 },
          { productId: P("C"), variantId: V("c"), quantity: 1 },
        ],
      }),
    );
    expect(again).toEqual({ status: "duplicate" });
    expect(await readEdges(db, tenantA)).toEqual(before);
  });

  it("keeps each tenant's graph and receipts invisible to the other tenant", async () => {
    expect(await readEdges(db, tenantB)).toEqual([]);
    const sameOrderInB = await consumeOrderCreated(
      deps(),
      tenantB,
      order({
        orderId: "gid://shopify/Order/1",
        lines: [
          { productId: P("X"), variantId: V("x"), quantity: 1 },
          { productId: P("Y"), variantId: V("y"), quantity: 1 },
        ],
      }),
    );
    expect(sameOrderInB.status).toBe("processed");
    const edgesB = await readEdges(db, tenantB);
    expect(edgesB.map((e) => e.source_product_id).toSorted()).toEqual([P("X"), P("Y")]);
    expect((await readEdges(db, tenantA)).some((e) => e.source_product_id === P("X"))).toBe(false);

    await withTenantTransaction(db.pool, tenantB, async (client) => {
      const receipts = await client.query<{ order_id: string }>(
        "select order_id from convert.order_receipts",
      );
      expect(receipts.rows).toEqual([{ order_id: "gid://shopify/Order/1" }]);
      const counts = await client.query("select 1 from convert.copurchase_product_counts");
      expect(counts.rows).toHaveLength(2);
    });
  });

  it("attributes server-recorded exposures, rejects untruthful claims, and rolls up lift once", async () => {
    await exposeCart(db, tenantA, "cart-treated-1", "monetize_upsell", false);
    await exposeCart(db, tenantA, "cart-treated-2", "monetize_upsell", false);
    await exposeCart(db, tenantA, "cart-holdout-1", "control", true);
    await exposeCart(db, tenantA, "cart-holdout-2", "control", true);
    await exposeCart(db, tenantA, "cart-liar", "control", true);

    const treated = await consumeOrderCreated(
      deps(),
      tenantA,
      order({
        orderId: "gid://shopify/Order/100",
        cartToken: "cart-treated-1",
        subtotalCents: 9000,
        checkoutExperiments: { [EXPERIMENT]: "monetize_upsell" },
        lines: [{ productId: P("A"), variantId: V("a"), quantity: 1 }],
      }),
    );
    expect(treated).toMatchObject({ status: "processed", attributed: 1, rejectedClaims: 0 });

    const holdout = await consumeOrderCreated(
      deps(),
      tenantA,
      order({
        orderId: "gid://shopify/Order/101",
        cartToken: "cart-holdout-1",
        subtotalCents: 4000,
        checkoutExperiments: { [EXPERIMENT]: "control" },
        lines: [{ productId: P("B"), variantId: V("b"), quantity: 1 }],
      }),
    );
    expect(holdout).toMatchObject({ attributed: 1, rejectedClaims: 0 });

    // The client claims treatment, but the server bucketed this cart into the holdout.
    const liar = await consumeOrderCreated(
      deps(),
      tenantA,
      order({
        orderId: "gid://shopify/Order/102",
        cartToken: "cart-liar",
        subtotalCents: 100000,
        checkoutExperiments: { [EXPERIMENT]: "monetize_upsell", exp_unknown: "x" },
        lines: [{ productId: P("B"), variantId: V("b"), quantity: 1 }],
      }),
    );
    expect(liar).toMatchObject({ attributed: 0, rejectedClaims: 2 });

    // Replay of the treated order must not double count.
    expect(
      await consumeOrderCreated(
        deps(),
        tenantA,
        order({
          orderId: "gid://shopify/Order/100",
          cartToken: "cart-treated-1",
          subtotalCents: 9000,
          checkoutExperiments: { [EXPERIMENT]: "monetize_upsell" },
        }),
      ),
    ).toEqual({ status: "duplicate" });

    await withTenantTransaction(db.pool, tenantA, async (client) => {
      const exposures = await client.query<{
        variant_key: string;
        order_id: string | null;
        attributed_revenue_cents: string | null;
        attributed_currency_code: string | null;
        converted: boolean;
      }>(
        `select variant_key, order_id, attributed_revenue_cents::text, attributed_currency_code,
                converted_at is not null as converted
         from convert.experiment_exposures order by exposed_at, exposure_id`,
      );
      const converted = exposures.rows.filter((r) => r.converted);
      expect(converted).toEqual([
        {
          variant_key: "monetize_upsell",
          order_id: "gid://shopify/Order/100",
          attributed_revenue_cents: "9000",
          attributed_currency_code: "USD",
          converted: true,
        },
        {
          variant_key: "control",
          order_id: "gid://shopify/Order/101",
          attributed_revenue_cents: "4000",
          attributed_currency_code: "USD",
          converted: true,
        },
      ]);

      const rollups = await client.query<{
        variant_key: string;
        surface: string;
        impressions: string;
        orders_count: string;
        attributed_revenue_cents: string;
        incremental_revenue_cents: string;
      }>(
        `select variant_key, surface, impressions::text, orders_count::text,
                attributed_revenue_cents::text, incremental_revenue_cents::text
         from convert.events_rollup_daily
         where experiment_key = $1 and rollup_date = $2
         order by variant_key`,
        [EXPERIMENT, TODAY],
      );
      // Holdout revenue per impression = 4000 / 3; treatment incremental = 9000 - 2 * 4000 / 3.
      expect(rollups.rows).toEqual([
        {
          variant_key: "control",
          surface: "thank_you",
          impressions: "3",
          orders_count: "1",
          attributed_revenue_cents: "4000",
          incremental_revenue_cents: "0",
        },
        {
          variant_key: "monetize_upsell",
          surface: "thank_you",
          impressions: "2",
          orders_count: "1",
          attributed_revenue_cents: "9000",
          incremental_revenue_cents: String(Math.round(9000 - (2 * 4000) / 3)),
        },
      ]);
    });

    const attributedEvents = hostPort.events.filter(
      (e) => e.eventName === "checkout_experiment_attributed",
    );
    expect(attributedEvents.map((e) => e.properties)).toEqual([
      {
        experimentKey: EXPERIMENT,
        variantKey: "monetize_upsell",
        holdout: false,
        orderId: "gid://shopify/Order/100",
        attributedRevenueCents: 9000,
        currencyCode: "USD",
      },
      {
        experimentKey: EXPERIMENT,
        variantKey: "control",
        holdout: true,
        orderId: "gid://shopify/Order/101",
        attributedRevenueCents: 4000,
        currencyCode: "USD",
      },
    ]);
    expect(JSON.stringify(hostPort.events)).not.toContain("cart-treated-1");
  });

  it("applies concurrent scalar and batch deliveries with canonical and dual scopes exactly once", async () => {
    const tenantC = (await provisionPilotTenant(db.pool, "1003")).tenantId;
    const products = ["K", "L", "M", "N"];
    const bothOpen = deferred<void>();
    const overlappingPids: number[] = [];
    const writers = (["canonical", "dual"] as const).map((mode) => {
      let first = true;
      return observeOrderWriter(db.pool, {
        mode,
        async afterBegin({ pid }) {
          if (!first) return;
          first = false;
          overlappingPids.push(pid);
          if (overlappingPids.length === 2) bothOpen.resolve();
          await bothOpen.promise;
        },
      });
    });
    const deliveries = Array.from({ length: 12 }, (_, i) =>
      order({
        orderId: `gid://shopify/Order/c${i}`,
        cartToken: i === 0 ? "mixed-delivery" : undefined,
        lines: [products[i % 4]!, products[(i + 1) % 4]!, products[(i + 2) % 4]!].map((p) => ({
          productId: P(p),
          variantId: V(p.toLowerCase()),
          quantity: 1,
        })),
      }),
    );
    await exposeCart(db, tenantC, "mixed-delivery", "control", true);
    const results = await Promise.all(
      writers.flatMap(({ pool }) =>
        deliveries.map((delivery) => consumeOrderCreated({ ...deps(), pool }, tenantC, delivery)),
      ),
    );
    expect(new Set(overlappingPids).size).toBe(2);
    expect(new Set(overlappingPids)).toEqual(
      new Set(writers.map(({ transactions }) => transactions[0]!.pid)),
    );
    for (const [index, { transactions }] of writers.entries()) {
      const dual = index === 1;
      expect(transactions.map(({ scope }) => scope)).toEqual(
        transactions.map(() => ({
          workspace: tenantC,
          legacy: dual ? tenantC : null,
          emitted: dual ? ["app.workspace_id", "app.current_tenant_id"] : ["app.workspace_id"],
        })),
      );
      expectCommittedReceipts(transactions, ["scalar", "batch"]);
      expect(transactions.map(({ receipt }) => receipt?.arbiter)).toEqual([
        "workspace_id",
        "workspace_id",
      ]);
      expect(transactions.map(({ receipt }) => receipt!.submitted)).toEqual([
        [deliveries[0]!.orderId],
        deliveries.slice(1).map(({ orderId }) => orderId),
      ]);
    }
    const allOrderIds = deliveries.map(({ orderId }) => orderId).toSorted();
    expect(
      writers
        .flatMap(({ transactions }) => transactions.flatMap(({ receipt }) => receipt!.inserted))
        .toSorted(),
    ).toEqual(allOrderIds);
    expect(results.filter((r) => r.status === "processed")).toHaveLength(12);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(12);
    expect(results.filter((r) => r.status === "processed" && r.attributed === 1)).toHaveLength(1);
    await withTenantTransaction(db.pool, tenantC, async (client) => {
      const persisted = await client.query(
        `select (select count(*)::int from convert.order_receipts) as receipts,
                (select order_count::int from convert.tenant_order_counters) as orders,
                (select sum(orders_count)::int from convert.events_rollup_daily
                  where experiment_key = $1) as attributions`,
        [EXPERIMENT],
      );
      expect(persisted.rows).toEqual([{ receipts: 12, orders: 12, attributions: 1 }]);
      const receipts = await client.query<{ order_id: string }>(
        "select order_id from convert.order_receipts order by order_id",
      );
      expect(receipts.rows.map(({ order_id }) => order_id)).toEqual(allOrderIds);
      const counts = await client.query<{ product_id: string; order_count: number }>(
        "select product_id, order_count::int as order_count from convert.copurchase_product_counts order by product_id",
      );
      expect(counts.rows).toEqual(products.map((p) => ({ product_id: P(p), order_count: 9 })));
      const pairs = await client.query(
        `select source_product_id, target_product_id, cooccurrence_count::int
           from convert.copurchase_edges order by source_product_id, target_product_id`,
      );
      expect(pairs.rows).toEqual(
        products.flatMap((source) =>
          products
            .filter((target) => target !== source)
            .map((target) => ({
              source_product_id: P(source),
              target_product_id: P(target),
              cooccurrence_count: 6,
            })),
        ),
      );
      const support = await client.query<{ bad: string }>(
        `select count(*)::text as bad from convert.copurchase_edges
         where abs(support - cooccurrence_count / 12.0) > 1e-9`,
      );
      expect(support.rows[0]?.bad).toBe("0");
    });
  });

  it("rejects the commit assertion even when a failed batch is recovered by scalar retries", async () => {
    const tenantId = (await provisionPilotTenant(db.pool, "1099")).tenantId;
    const { pool, transactions } = observeOrderWriter(db.pool, { failBatch: true });
    const deliveries = ["first", "second", "third"].map((orderId) => order({ orderId }));
    const results = await Promise.all(
      deliveries.map((delivery) => consumeOrderCreated({ ...deps(), pool }, tenantId, delivery)),
    );
    expect(results.map(({ status }) => status)).toEqual(["processed", "processed", "processed"]);
    expect(
      transactions.map(({ receipt, outcome, errors }) => [receipt?.shape, outcome, errors]),
    ).toEqual([
      ["scalar", "COMMIT", []],
      ["batch", "ROLLBACK", ["22012"]],
      ["scalar", "COMMIT", []],
      ["scalar", "COMMIT", []],
    ]);
    expect(transactions[1]?.receipt?.inserted).toEqual(["second", "third"]);
    expect(() => expectCommittedReceipts(transactions, ["scalar", "batch"])).toThrow();
  });

  it("attributes a holdout order without note_attributes through its cart token hash", async () => {
    const tenantD = (await provisionPilotTenant(db.pool, "1004")).tenantId;
    await exposeCart(db, tenantD, "cart-express-holdout", "control", true);
    const result = await consumeOrderCreated(
      deps(),
      tenantD,
      order({
        orderId: "gid://shopify/Order/400",
        cartToken: "cart-express-holdout",
        subtotalCents: 2500,
        lines: [{ productId: P("A"), variantId: V("a"), quantity: 1 }],
      }),
    );
    expect(result).toMatchObject({ status: "processed", attributed: 1, rejectedClaims: 0 });
    await withTenantTransaction(db.pool, tenantD, async (client) => {
      const rollup = await client.query<{ variant_key: string; orders_count: string }>(
        `select variant_key, orders_count::text from convert.events_rollup_daily
         where experiment_key = $1`,
        [EXPERIMENT],
      );
      expect(rollup.rows).toEqual([{ variant_key: "control", orders_count: "1" }]);
    });
  });

  it("books a conversion on its exposure's UTC cohort date and survives the experiment's deletion", async () => {
    const tenantE = (await provisionPilotTenant(db.pool, "1005")).tenantId;
    await exposeCart(db, tenantE, "cart-midnight", "monetize_upsell", false);
    // Move the exposure and its impression to 23:59:59 UTC yesterday, as if rendered just before midnight.
    const yesterday = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate()));
    yesterday.setUTCSeconds(-1);
    const cohort = yesterday.toISOString().slice(0, 10);
    await withTenantTransaction(db.pool, tenantE, async (client) => {
      await client.query("update convert.experiment_exposures set exposed_at = $1", [yesterday]);
      await client.query("update convert.events_rollup_daily set rollup_date = $1", [cohort]);
      await client.query("delete from convert.experiments where key = $1", [EXPERIMENT]);
    });

    const result = await consumeOrderCreated(
      deps(),
      tenantE,
      order({
        orderId: "gid://shopify/Order/500",
        cartToken: "cart-midnight",
        subtotalCents: 7000,
        checkoutExperiments: { [EXPERIMENT]: "monetize_upsell" },
        lines: [{ productId: P("A"), variantId: V("a"), quantity: 1 }],
      }),
    );
    expect(result).toMatchObject({ attributed: 1, rejectedClaims: 0 });
    await withTenantTransaction(db.pool, tenantE, async (client) => {
      const rollup = await client.query<{
        rollup_date: string;
        surface: string;
        impressions: string;
        orders_count: string;
      }>(
        `select to_char(rollup_date, 'YYYY-MM-DD') as rollup_date, surface, impressions::text,
                orders_count::text
         from convert.events_rollup_daily where experiment_key = $1`,
        [EXPERIMENT],
      );
      expect(rollup.rows).toEqual([
        { rollup_date: cohort, surface: "thank_you", impressions: "1", orders_count: "1" },
      ]);
    });
  });

  it("keeps a processed delivery processed when analytics delivery fails", async () => {
    const tenantF = (await provisionPilotTenant(db.pool, "1006")).tenantId;
    await exposeCart(db, tenantF, "cart-analytics-down", "monetize_upsell", false);
    hostPort.failAnalytics(true);
    try {
      const result = await consumeOrderCreated(
        deps(),
        tenantF,
        order({
          orderId: "gid://shopify/Order/600",
          cartToken: "cart-analytics-down",
          lines: [{ productId: P("A"), variantId: V("a"), quantity: 1 }],
        }),
      );
      expect(result).toMatchObject({ status: "processed", attributed: 1 });
    } finally {
      hostPort.failAnalytics(false);
    }
  });

  it("never stores raw cart tokens", async () => {
    const res = await db.pool.query<{ hits: string }>(
      `select count(*)::text as hits from (
         select row_to_json(e)::text as j from convert.experiment_exposures e
         union all select row_to_json(r)::text from convert.order_receipts r
       ) rows where j like '%cart-treated%' or j like '%cart-holdout%'`,
    );
    expect(res.rows[0]?.hits).toBe("0");
  });
});

describe("parseOrderWebhook", () => {
  it.each([
    ["JPY", "9007199254740991", 9007199254740991],
    ["CLF", "1.00005", 10001],
    ["USD", "1.230000", 123],
  ])("accepts every amount the shared converter accepts: %s %s", (currency, amount, minor) => {
    const parsed = parseOrderWebhook(
      JSON.stringify({
        id: 7002,
        subtotal_price: amount,
        currency,
        created_at: "2026-12-16T10:00:00Z",
        line_items: [],
      }),
    );
    expect(parsed).toMatchObject({ subtotalCents: minor, currencyCode: currency });
  });

  it("normalizes a Shopify/Commerce orders/create body into GIDs and integer cents", () => {
    const parsed = parseOrderWebhook(
      JSON.stringify({
        id: 820982911946154500,
        admin_graphql_api_id: "gid://shopify/Order/820982911946154508",
        cart_token: "tok_123",
        subtotal_price: "59.98",
        currency: "USD",
        created_at: "2026-12-16T10:00:00-05:00",
        email: "buyer@example.com",
        line_items: [
          { product_id: 632910392, variant_id: 808950810, quantity: 2 },
          { product_id: null, variant_id: null, quantity: 1 },
        ],
        note_attributes: [
          { name: "gift_message", value: "Happy birthday" },
          { name: "checkout_experiments", value: '{"exp_a":"treatment"}' },
        ],
      }),
    );
    expect(parsed).toEqual({
      orderId: "gid://shopify/Order/820982911946154508",
      cartToken: "tok_123",
      subtotalCents: 5998,
      currencyCode: "USD",
      orderedAt: new Date("2026-12-16T15:00:00.000Z"),
      lines: [
        {
          productId: "gid://shopify/Product/632910392",
          variantId: "gid://shopify/ProductVariant/808950810",
          quantity: 2,
        },
      ],
      checkoutExperiments: { exp_a: "treatment" },
    });
    expect(JSON.stringify(parsed)).not.toContain("buyer@example.com");
  });

  it("tolerates non-string note attributes, zero-quantity lines, numeric ids, and 3-decimal currencies", () => {
    const parsed = parseOrderWebhook(
      JSON.stringify({
        id: 7001,
        subtotal_price: "10.005",
        currency: "KWD",
        created_at: "2026-12-16T10:00:00Z",
        line_items: [
          { product_id: 1, variant_id: 11, quantity: 0 },
          { product_id: 2, variant_id: 22, quantity: 1 },
        ],
        note_attributes: [
          { name: "gift", value: { nested: true } },
          { name: "count", value: 3 },
          { name: "empty" },
          { name: "checkout_experiments", value: '{"exp_a":"treatment"}' },
        ],
      }),
    );
    expect(parsed).toMatchObject({
      orderId: "gid://shopify/Order/7001",
      subtotalCents: 10005,
      lines: [
        {
          productId: "gid://shopify/Product/2",
          variantId: "gid://shopify/ProductVariant/22",
          quantity: 1,
        },
      ],
      checkoutExperiments: { exp_a: "treatment" },
    });
    const numericAttribute = parseOrderWebhook(
      JSON.stringify({
        id: 1,
        subtotal_price: "1.00",
        currency: "USD",
        created_at: "2026-12-16T10:00:00Z",
        line_items: [],
        note_attributes: [{ name: "checkout_experiments", value: 42 }],
      }),
    );
    expect(numericAttribute.checkoutExperiments).toEqual({});
  });

  it("refuses subtotals that are not safe integer cents and order ids that are not canonical", () => {
    const base = {
      admin_graphql_api_id: "gid://shopify/Order/5",
      currency: "USD",
      created_at: "2026-12-16T10:00:00Z",
      line_items: [],
    };
    for (const subtotal_price of ["99999999999999999.99", "1.2345678", "-1.00", "1e3"]) {
      expect(
        () => parseOrderWebhook(JSON.stringify({ ...base, subtotal_price })),
        subtotal_price,
      ).toThrow(OrderPayloadError);
    }
    expect(() =>
      parseOrderWebhook(
        JSON.stringify({
          ...base,
          subtotal_price: "1.00",
          admin_graphql_api_id: "gid://shopify/Product/5",
        }),
      ),
    ).toThrow(OrderPayloadError);
    expect(() =>
      parseOrderWebhook(
        JSON.stringify({
          ...base,
          subtotal_price: "1.00",
          line_items: [{ product_id: 1, variant_id: 2, quantity: -1 }],
        }),
      ),
    ).toThrow(OrderPayloadError);
  });

  it("scales subtotals by ISO-4217 digits and rounds extra places half up", () => {
    const parse = (subtotal_price: string, currency: string) =>
      parseOrderWebhook(
        JSON.stringify({
          id: 9,
          subtotal_price,
          currency,
          created_at: "2026-12-16T10:00:00Z",
          line_items: [],
        }),
      ).subtotalCents;
    expect(parse("12.34", "USD")).toBe(1234);
    expect(parse("12.345", "USD")).toBe(1235);
    expect(parse("3500", "JPY")).toBe(3500);
    expect(parse("3500.00", "JPY")).toBe(3500);
    expect(parse("12.345", "KWD")).toBe(12345);
    expect(parse("12.34", "idr")).toBe(1234);
    expect(parse("1.0000", "CLF")).toBe(10000);
    expect(() => parse("1.00", "XXX")).toThrow(OrderPayloadError);
  });

  it("rejects malformed bodies and ignores malformed experiment attributes", () => {
    expect(() => parseOrderWebhook("not json")).toThrow(OrderPayloadError);
    expect(() => parseOrderWebhook(JSON.stringify({ id: 1 }))).toThrow(OrderPayloadError);
    const parsed = parseOrderWebhook(
      JSON.stringify({
        admin_graphql_api_id: "gid://shopify/Order/5",
        subtotal_price: "1.00",
        currency: "usd",
        created_at: "2026-12-16T10:00:00Z",
        line_items: [],
        note_attributes: [{ name: "checkout_experiments", value: "{broken" }],
      }),
    );
    expect(parsed.checkoutExperiments).toEqual({});
    expect(parsed.currencyCode).toBe("USD");
    expect(parsed.cartToken).toBeUndefined();
  });
});

describe("orders/create through the host-kit webhook receiver", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  it.each(["shopify", "commerce"] as const)(
    "processes a signed %s delivery once and re-reads header-only orders before trusting them",
    async (kind) => {
      const world = createFakeWorld(kind);
      const installed = await world.installShop(0);
      const tenant = await provisionPilotTenant(db.pool, kind === "shopify" ? "2001" : "2002");
      const hostPort = createInMemoryHostPort({ foreignOrderIds: ["gid://shopify/Order/666"] });
      const receiver = createWebhookReceiver({
        ...world.webhooks,
        topics: {
          "orders/create": createOrdersCreateTopicHandler({
            pool: db.pool,
            hostPort,
            subjectHashKey: SUBJECT_KEY,
            resolveTenantId: async (key) =>
              JSON.stringify(key) === JSON.stringify(installed.tenant)
                ? tenant.tenantId
                : undefined,
          }),
        },
      });
      const body = {
        admin_graphql_api_id: "gid://shopify/Order/555",
        subtotal_price: "20.00",
        currency: "USD",
        created_at: "2026-12-16T10:00:00Z",
        line_items: [
          { product_id: 1, variant_id: 11, quantity: 1 },
          { product_id: 2, variant_id: 22, quantity: 1 },
        ],
      };
      const signed = world.fake.sign(installed.shop, "orders/create", body);
      expect(
        (await receiver.receive({ rawBody: signed.body, headers: signed.headers })).outcome,
      ).toBe("processed");
      const foreign = world.fake.sign(installed.shop, "orders/create", {
        ...body,
        admin_graphql_api_id: "gid://shopify/Order/666",
      });
      expect(
        (await receiver.receive({ rawBody: foreign.body, headers: foreign.headers })).status,
      ).toBe(200);

      await withTenantTransaction(db.pool, tenant.tenantId, async (client) => {
        const receipts = await client.query<{ order_id: string }>(
          "select order_id from convert.order_receipts order by order_id",
        );
        // Commerce signatures prove the shop; Shopify's header-only proof requires the re-read.
        expect(receipts.rows.map((r) => r.order_id)).toEqual(
          kind === "commerce"
            ? ["gid://shopify/Order/555", "gid://shopify/Order/666"]
            : ["gid://shopify/Order/555"],
        );
      });
    },
  );

  it.each([
    ["503", "unavailable"],
    ["429", "unavailable"],
  ] as const)(
    "answers 500 so Shopify retries when the ownership re-read fails transiently (%s)",
    async (_label, ownership) => {
      const world = createFakeWorld("shopify");
      const installed = await world.installShop(0);
      const tenant = await provisionPilotTenant(db.pool, `30${_label}`);
      const hostPort = createInMemoryHostPort();
      const receiver = createWebhookReceiver({
        ...world.webhooks,
        topics: {
          "orders/create": createOrdersCreateTopicHandler({
            pool: db.pool,
            hostPort,
            subjectHashKey: SUBJECT_KEY,
            resolveTenantId: async () => tenant.tenantId,
          }),
        },
      });
      const signed = world.fake.sign(installed.shop, "orders/create", {
        admin_graphql_api_id: "gid://shopify/Order/777",
        subtotal_price: "20.00",
        currency: "USD",
        created_at: "2026-12-16T10:00:00Z",
        line_items: [{ product_id: 1, variant_id: 11, quantity: 1 }],
      });
      const readReceipts = (): Promise<string[]> =>
        withTenantTransaction(db.pool, tenant.tenantId, async (client) => {
          const res = await client.query<{ order_id: string }>(
            "select order_id from convert.order_receipts",
          );
          return res.rows.map((r) => r.order_id);
        });

      hostPort.setOrderOwnership(ownership);
      const failed = await receiver.receive({ rawBody: signed.body, headers: signed.headers });
      expect(failed).toMatchObject({ status: 500, outcome: "handler_failed" });
      expect(await readReceipts()).toEqual([]);

      // Shopify's retry of the same delivery succeeds once the host answers again.
      hostPort.setOrderOwnership(undefined);
      const retried = await receiver.receive({ rawBody: signed.body, headers: signed.headers });
      expect(retried).toMatchObject({ status: 200, outcome: "processed" });
      expect(await readReceipts()).toEqual(["gid://shopify/Order/777"]);
    },
  );

  it("drops a header-only delivery with 200 when the host says the order is not the tenant's", async () => {
    const world = createFakeWorld("shopify");
    const installed = await world.installShop(0);
    const tenant = await provisionPilotTenant(db.pool, "3404");
    const hostPort = createInMemoryHostPort();
    hostPort.setOrderOwnership("not_found");
    const receiver = createWebhookReceiver({
      ...world.webhooks,
      topics: {
        "orders/create": createOrdersCreateTopicHandler({
          pool: db.pool,
          hostPort,
          subjectHashKey: SUBJECT_KEY,
          resolveTenantId: async () => tenant.tenantId,
        }),
      },
    });
    const signed = world.fake.sign(installed.shop, "orders/create", {
      admin_graphql_api_id: "gid://shopify/Order/888",
      subtotal_price: "20.00",
      currency: "USD",
      created_at: "2026-12-16T10:00:00Z",
      line_items: [{ product_id: 1, variant_id: 11, quantity: 1 }],
    });
    expect(await receiver.receive({ rawBody: signed.body, headers: signed.headers })).toMatchObject(
      { status: 200, outcome: "processed" },
    );
    await withTenantTransaction(db.pool, tenant.tenantId, async (client) => {
      const res = await client.query("select 1 from convert.order_receipts");
      expect(res.rows).toEqual([]);
    });
  });

  it.each([
    ["a NUL cart_token", "3405", { cart_token: "tok\u0000en" }],
    ["a year-0000 created_at", "3406", { created_at: "0000-01-01T00:00:00Z" }],
    [
      "oversized note_attributes",
      "3407",
      {
        note_attributes: Array.from({ length: 101 }, (_, i) => ({ name: `n${i}`, value: "v" })),
      },
    ],
  ])(
    "drops a signed delivery with %s instead of failing it for a retry",
    async (_label, shopId, extra) => {
      const world = createFakeWorld("shopify");
      const installed = await world.installShop(0);
      const tenant = await provisionPilotTenant(db.pool, shopId);
      const receiver = createWebhookReceiver({
        ...world.webhooks,
        topics: {
          "orders/create": createOrdersCreateTopicHandler({
            pool: db.pool,
            hostPort: createInMemoryHostPort(),
            subjectHashKey: SUBJECT_KEY,
            resolveTenantId: async () => tenant.tenantId,
          }),
        },
      });
      const signed = world.fake.sign(installed.shop, "orders/create", {
        admin_graphql_api_id: "gid://shopify/Order/889",
        subtotal_price: "20.00",
        currency: "USD",
        created_at: "2026-12-16T10:00:00Z",
        line_items: [{ product_id: 1, variant_id: 11, quantity: 1 }],
        ...extra,
      });
      expect(
        await receiver.receive({ rawBody: signed.body, headers: signed.headers }),
      ).toMatchObject({ status: 200, outcome: "processed" });
      await withTenantTransaction(db.pool, tenant.tenantId, async (client) => {
        const res = await client.query("select 1 from convert.order_receipts");
        expect(res.rows).toEqual([]);
      });
    },
  );
});

describe("normalizeOrderId (Shopify wire boundary vs Archway-native)", () => {
  const UUID = "0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d";

  it("keeps Shopify and Archway GIDs verbatim and namespaces bare numerics", () => {
    expect(normalizeOrderId("gid://shopify/Order/123")).toBe("gid://shopify/Order/123");
    expect(normalizeOrderId("gid://archway/Order/123")).toBe("gid://archway/Order/123");
    expect(normalizeOrderId(`gid://archway/Order/${UUID}`)).toBe(`gid://archway/Order/${UUID}`);
    expect(normalizeOrderId("123")).toBe("gid://shopify/Order/123");
    expect(normalizeOrderId("123", "shopify")).toBe("gid://shopify/Order/123");
    expect(normalizeOrderId("123", "archway")).toBe("gid://archway/Order/123");
    // An explicit GID is never rewritten by the namespace hint.
    expect(normalizeOrderId("gid://shopify/Order/5", "archway")).toBe("gid://shopify/Order/5");
  });

  it("refuses malformed, unsafe, and unknown-namespace ids", () => {
    for (const raw of [
      "",
      "0",
      "01",
      "gid://shopify/Order/",
      "gid://shopify/Order/abc",
      "gid://shopify/Order/12345678901234567890123",
      "gid://shopify/Order/" + UUID,
      "gid://archway/Order/",
      "gid://archway/Order/../x",
      "gid://archway/Order/a b",
      "gid://archway/Order/a\nb",
      "gid://archway/Order/-abc",
      "gid://archway/Order/0",
      "gid://archway/Order/0123",
      `gid://archway/Order/${"1".repeat(21)}`,
      `gid://archway/Order/${"a".repeat(65)}`,
      "gid://other/Order/1",
      "gid://archway/Product/1",
      " gid://archway/Order/1",
      "12 ",
    ]) {
      expect(normalizeOrderId(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });
});

describe("parseOrderWebhook namespace derivation", () => {
  const base = {
    subtotal_price: "10.00",
    currency: "USD",
    created_at: "2026-12-16T10:00:00Z",
  };

  it("emits zero shopify strings for an Archway-native order", () => {
    const raw = JSON.stringify({
      ...base,
      admin_graphql_api_id: "gid://archway/Order/0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d",
      line_items: [
        { product_id: 11, variant_id: 22, quantity: 1 },
        {
          product_id: "gid://archway/Product/p-abc",
          variant_id: "gid://archway/ProductVariant/v-abc",
          quantity: 2,
        },
      ],
    });
    const parsed = parseOrderWebhook(raw);
    expect(parsed.orderId).toBe("gid://archway/Order/0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d");
    expect(parsed.lines).toEqual([
      {
        productId: "gid://archway/Product/11",
        variantId: "gid://archway/ProductVariant/22",
        quantity: 1,
      },
      {
        productId: "gid://archway/Product/p-abc",
        variantId: "gid://archway/ProductVariant/v-abc",
        quantity: 2,
      },
    ]);
    expect(JSON.stringify(parsed)).not.toContain("shopify");
  });

  it("leaves Shopify-compat orders unchanged and honors the default namespace for bare ids", () => {
    const shopify = parseOrderWebhook(
      JSON.stringify({
        ...base,
        admin_graphql_api_id: "gid://shopify/Order/9",
        line_items: [{ product_id: 1, variant_id: 2, quantity: 1 }],
      }),
    );
    expect(shopify.lines[0]).toEqual({
      productId: "gid://shopify/Product/1",
      variantId: "gid://shopify/ProductVariant/2",
      quantity: 1,
    });
    const bare = JSON.stringify({
      ...base,
      id: 77,
      line_items: [{ product_id: 1, variant_id: 2, quantity: 1 }],
    });
    expect(parseOrderWebhook(bare).orderId).toBe("gid://shopify/Order/77");
    const native = parseOrderWebhook(bare, { defaultNamespace: "archway" });
    expect(native.orderId).toBe("gid://archway/Order/77");
    expect(native.lines[0]?.variantId).toBe("gid://archway/ProductVariant/2");
  });

  it("refuses line ids of the wrong kind or format", () => {
    for (const line of [
      { product_id: "gid://shopify/ProductVariant/1", variant_id: 2 },
      { product_id: 1, variant_id: "gid://archway/Product/2" },
      { product_id: "gid://other/Product/1", variant_id: 2 },
      { product_id: "gid://archway/Product/../x", variant_id: 2 },
      { product_id: 1, variant_id: "gid://shopify/ProductVariant/abc" },
      { product_id: "gid://shopify/Product/p-abc", variant_id: 2 },
      { product_id: 1, variant_id: "gid://archway/ProductVariant/0" },
      { product_id: 1, variant_id: "gid://archway/ProductVariant/09" },
      { product_id: 1, variant_id: `gid://archway/ProductVariant/${"9".repeat(21)}` },
    ]) {
      expect(() =>
        parseOrderWebhook(
          JSON.stringify({
            ...base,
            admin_graphql_api_id: "gid://shopify/Order/9",
            line_items: [{ ...line, quantity: 1 }],
          }),
        ),
      ).toThrow(OrderPayloadError);
    }
  });

  it("validates line gids before dropping zero-quantity or incomplete lines", () => {
    for (const line of [
      { product_id: 1, variant_id: "gid://archway/Product/2", quantity: 0 },
      { product_id: "gid://shopify/ProductVariant/1", variant_id: 2, quantity: 0 },
      { product_id: null, variant_id: "gid://shopify/ProductVariant/abc", quantity: 1 },
      { variant_id: 2, product_id: "gid://archway/ProductVariant/1", quantity: 0 },
    ]) {
      expect(() =>
        parseOrderWebhook(
          JSON.stringify({
            ...base,
            admin_graphql_api_id: "gid://shopify/Order/9",
            line_items: [line],
          }),
        ),
      ).toThrow(OrderPayloadError);
    }
    const ok = parseOrderWebhook(
      JSON.stringify({
        ...base,
        admin_graphql_api_id: "gid://shopify/Order/9",
        line_items: [{ product_id: 1, variant_id: 2, quantity: 0 }],
      }),
    );
    expect(ok.lines).toEqual([]);
  });
});

describe("order webhook line-item and co-purchase bounds", () => {
  const base = {
    admin_graphql_api_id: "gid://shopify/Order/77",
    subtotal_price: "1.00",
    currency: "USD",
    created_at: "2026-12-16T10:00:00Z",
  };
  const lines = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      product_id: i + 1,
      variant_id: i + 1001,
      quantity: 1,
    }));

  it("accepts exactly 250 line items and refuses 251 before processing", () => {
    expect(
      parseOrderWebhook(JSON.stringify({ ...base, line_items: lines(250) })).lines,
    ).toHaveLength(250);
    expect(() => parseOrderWebhook(JSON.stringify({ ...base, line_items: lines(251) }))).toThrow(
      OrderPayloadError,
    );
  });

  describe("on PostgreSQL 18", () => {
    let db: TestDb;
    beforeAll(async () => {
      db = await createTestDb(4);
    });
    afterAll(async () => {
      await db.drop();
    });

    it("expands pairs for only the first 50 sorted distinct products, on ingest and rebuild", async () => {
      const tenantId = (await provisionPilotTenant(db.pool, "2001")).tenantId;
      const ids = Array.from({ length: 60 }, (_, i) => String(100 + i));
      // Shuffle so the cap must sort rather than rely on arrival order.
      const shuffled = [...ids].reverse();
      const result = await consumeOrderCreated(
        {
          pool: db.pool,
          hostPort: createInMemoryHostPort(),
          subjectHashKey: SUBJECT_KEY,
        },
        tenantId,
        order({
          orderId: "gid://shopify/Order/cap1",
          lines: shuffled.map((id) => ({ productId: P(id), variantId: V(id), quantity: 1 })),
        }),
      );
      expect(result.status).toBe("processed");
      const expectedSources = ids.slice(0, MAX_COPURCHASE_PRODUCTS).map((id) => P(id));
      const snapshot = async () =>
        withTenantTransaction(db.pool, tenantId, async (client) => {
          const edges = await client.query<{ s: string; t: string }>(
            `select source_product_id as s, target_product_id as t from convert.copurchase_edges
             order by 1, 2`,
          );
          const counts = await client.query<{ n: string }>(
            "select count(*)::text as n from convert.copurchase_product_counts",
          );
          return { edges: edges.rows, products: Number(counts.rows[0]?.n) };
        });
      const ingested = await snapshot();
      expect(ingested.edges).toHaveLength(50 * 49);
      expect(new Set(ingested.edges.map((e) => e.s))).toEqual(new Set(expectedSources));
      expect(new Set(ingested.edges.map((e) => e.t))).toEqual(new Set(expectedSources));
      // Counts still cover every product the order contained.
      expect(ingested.products).toBe(60);

      await withTenantTransaction(db.pool, tenantId, (client) =>
        rebuildCopurchaseMatrix(client, tenantId),
      );
      expect(await snapshot()).toEqual(ingested);
    });
  });
});

describe("orders/create poison pills are 400s, not retried 500s", () => {
  const base = {
    admin_graphql_api_id: "gid://shopify/Order/9",
    subtotal_price: "1.00",
    currency: "USD",
    created_at: "2026-12-16T10:00:00Z",
    line_items: [],
  };
  const parse = (extra: Record<string, unknown>) =>
    parseOrderWebhook(JSON.stringify({ ...base, ...extra }));

  it.each([
    ["a NUL byte in cart_token", { cart_token: "abc\u0000def" }],
    ["a control character in cart_token", { cart_token: "abc\u0007" }],
    ["a bidi override in cart_token", { cart_token: "abc\u202edef" }],
    ["a line separator in cart_token", { cart_token: "abc\u2028" }],
    ["a whitespace-only cart_token", { cart_token: "   " }],
    ["a NUL byte in checkout_token", { checkout_token: "chk\u0000ref" }],
    ["a bidi override in checkout_token", { checkout_token: "chk\u202eref" }],
    ["a control character in token", { token: "tok\u0007" }],
    ["an empty token", { token: "" }],
    ["a numeric checkout_token", { checkout_token: 42 }],
    ["year 0000 in created_at", { created_at: "0000-06-01T00:00:00Z" }],
    ["a day that does not exist", { created_at: "2026-02-30T10:00:00Z" }],
    [
      "too many note_attributes",
      {
        note_attributes: Array.from({ length: MAX_ORDER_NOTE_ATTRIBUTES + 1 }, (_, i) => ({
          name: `n${i}`,
          value: "v",
        })),
      },
    ],
  ])("refuses %s", (_label, extra) => {
    expect(() => parse(extra)).toThrow(OrderPayloadError);
  });

  it("accepts the boundaries", () => {
    expect(parse({ cart_token: "c1-token" }).cartToken).toBe("c1-token");
    expect(parse({ checkout_token: "chk_ref_uuid_123", token: "ord-tok" })).toMatchObject({
      checkoutToken: "chk_ref_uuid_123",
      orderToken: "ord-tok",
    });
    expect(parse({ checkout_token: null, token: null })).toMatchObject({
      checkoutToken: undefined,
      orderToken: undefined,
    });
    expect(parse({ created_at: "2028-02-29T10:00:00+14:00" }).orderId).toBe(
      "gid://shopify/Order/9",
    );
    expect(
      parse({
        note_attributes: Array.from({ length: MAX_ORDER_NOTE_ATTRIBUTES }, (_, i) => ({
          name: `n${i}`,
          value: "v",
        })),
      }).orderId,
    ).toBe("gid://shopify/Order/9");
  });
});

describe("co-purchase rebuild after customers/redact", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  const matrix = (tenantId: string) =>
    withTenantTransaction(db.pool, tenantId, async (client) => ({
      products: (
        await client.query(
          "select product_id, order_count::int from convert.copurchase_product_counts order by 1",
        )
      ).rows,
      variants: (
        await client.query(
          "select variant_id, order_count::int from convert.copurchase_variant_counts order by 1",
        )
      ).rows,
      edges: (
        await client.query(
          `select source_product_id, target_product_id, target_variant_id, cooccurrence_count::int,
                  support, confidence, lift
             from convert.copurchase_edges order by 1, 3`,
        )
      ).rows,
      counter: (
        await client.query(
          `select order_count::int, next_copurchase_refresh_at_order::int, copurchase_rebuild_required
             from convert.tenant_order_counters`,
        )
      ).rows,
    }));

  it("rebuilds the matrix from the surviving receipts on the next order, with no trace of the erased one", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "4001");
    const deps = { pool: db.pool, hostPort: createInMemoryHostPort(), subjectHashKey: SUBJECT_KEY };
    const ingest = (id: number, products: string[]) =>
      consumeOrderCreated(
        deps,
        tenantId,
        order({
          orderId: `gid://shopify/Order/${id}`,
          lines: products.map((p) => ({ productId: P(p), variantId: V(p), quantity: 1 })),
        }),
      );
    await ingest(1, ["P1", "P2"]);
    await ingest(2, ["P1", "P3"]);
    await ingest(3, ["P1", "P2", "P4"]);

    const redact = createConvertCustomerRedactHandler({
      pool: db.pool,
      resolveTenantId: async () => tenantId,
    });
    await redact({
      kind: "customer_redact",
      tenant: { kind: "shop", host: "shopify", deployment: "shopify", shopId: "4001" },
      webhookId: "w-1",
      receivedAt: new Date(),
      customerId: "9001",
      ordersToRedact: ["2"],
    } as unknown as Parameters<typeof redact>[0]);
    const redacted = await matrix(tenantId);
    expect(redacted).toMatchObject({ products: [], variants: [], edges: [] });
    expect(redacted.counter).toEqual([
      { order_count: 2, next_copurchase_refresh_at_order: 3, copurchase_rebuild_required: true },
    ]);

    expect(await ingest(4, ["P2", "P4"])).toMatchObject({ status: "processed", edgesUpdated: 2 });
    const ingested = await matrix(tenantId);
    expect(ingested.counter).toEqual([
      { order_count: 3, next_copurchase_refresh_at_order: 4, copurchase_rebuild_required: false },
    ]);
    // Receipts A, C and D: P1 twice, P2 three times, P4 twice, and nothing of P3.
    expect(ingested.products).toEqual([
      { product_id: P("P1"), order_count: 2 },
      { product_id: P("P2"), order_count: 3 },
      { product_id: P("P4"), order_count: 2 },
    ]);
    expect(JSON.stringify(ingested)).not.toContain("P3");
    const pair = (s: string, t: string) =>
      ingested.edges.find((e) => e.source_product_id === P(s) && e.target_variant_id === V(t));
    // A and C both pair P1 with P2.
    expect(pair("P1", "P2")).toMatchObject({ cooccurrence_count: 2 });
    expect(pair("P2", "P4")).toMatchObject({ cooccurrence_count: 2 });

    // Row for row what a fresh rebuild from the same receipts gives.
    await withTenantTransaction(db.pool, tenantId, (client) =>
      rebuildCopurchaseMatrix(client, tenantId),
    );
    expect(await matrix(tenantId)).toEqual(ingested);
  });

  it("rebuilds the matrix on a duplicate redelivery, counting the redelivered order once", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "4003");
    const deps = { pool: db.pool, hostPort: createInMemoryHostPort(), subjectHashKey: SUBJECT_KEY };
    const ingest = (id: number, products: string[]) =>
      consumeOrderCreated(
        deps,
        tenantId,
        order({
          orderId: `gid://shopify/Order/${id}`,
          lines: products.map((p) => ({ productId: P(p), variantId: V(p), quantity: 1 })),
        }),
      );
    await ingest(1, ["P1", "P2"]);
    await ingest(2, ["P1", "P3"]);
    await ingest(3, ["P1", "P2", "P4"]);

    const redact = createConvertCustomerRedactHandler({
      pool: db.pool,
      resolveTenantId: async () => tenantId,
    });
    await redact({
      kind: "customer_redact",
      tenant: { kind: "shop", host: "shopify", deployment: "shopify", shopId: "4003" },
      webhookId: "w-3",
      receivedAt: new Date(),
      customerId: "9001",
      ordersToRedact: ["2"],
    } as unknown as Parameters<typeof redact>[0]);
    expect((await matrix(tenantId)).counter[0]).toMatchObject({
      copurchase_rebuild_required: true,
    });

    expect(await ingest(1, ["P1", "P2"])).toEqual({ status: "duplicate" });
    const redelivered = await matrix(tenantId);
    expect(redelivered.counter).toEqual([
      { order_count: 2, next_copurchase_refresh_at_order: 3, copurchase_rebuild_required: false },
    ]);
    // Receipts A and C only: A counted once, nothing of the erased B.
    expect(redelivered.products).toEqual([
      { product_id: P("P1"), order_count: 2 },
      { product_id: P("P2"), order_count: 2 },
      { product_id: P("P4"), order_count: 1 },
    ]);
    expect(JSON.stringify(redelivered)).not.toContain("P3");
    expect(
      redelivered.edges.find(
        (e) => e.source_product_id === P("P1") && e.target_variant_id === V("P2"),
      ),
    ).toMatchObject({ cooccurrence_count: 2 });

    // Row for row what a fresh rebuild from the surviving receipts gives.
    await withTenantTransaction(db.pool, tenantId, (client) =>
      rebuildCopurchaseMatrix(client, tenantId),
    );
    expect(await matrix(tenantId)).toEqual(redelivered);
  });

  it("clears the flag on an explicit rebuild", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "4002");
    const deps = { pool: db.pool, hostPort: createInMemoryHostPort(), subjectHashKey: SUBJECT_KEY };
    for (const id of [1, 2]) {
      await consumeOrderCreated(
        deps,
        tenantId,
        order({
          orderId: `gid://shopify/Order/${id}`,
          lines: [
            { productId: P("X"), variantId: V("x"), quantity: 1 },
            { productId: P(`Y${id}`), variantId: V(`y${id}`), quantity: 1 },
          ],
        }),
      );
    }
    const redact = createConvertCustomerRedactHandler({
      pool: db.pool,
      resolveTenantId: async () => tenantId,
    });
    await redact({
      kind: "customer_redact",
      tenant: { kind: "shop", host: "shopify", deployment: "shopify", shopId: "4002" },
      webhookId: "w-2",
      receivedAt: new Date(),
      customerId: "9001",
      ordersToRedact: ["gid://shopify/Order/1"],
    } as unknown as Parameters<typeof redact>[0]);
    expect((await matrix(tenantId)).counter[0]).toMatchObject({
      copurchase_rebuild_required: true,
    });
    await withTenantTransaction(db.pool, tenantId, (client) =>
      rebuildCopurchaseMatrix(client, tenantId),
    );
    const rebuilt = await matrix(tenantId);
    expect(rebuilt.counter).toEqual([
      { order_count: 1, next_copurchase_refresh_at_order: 2, copurchase_rebuild_required: false },
    ]);
    expect(rebuilt.products).toEqual([
      { product_id: P("X"), order_count: 1 },
      { product_id: P("Y2"), order_count: 1 },
    ]);
  });

  it("logs and reports structured PII-free telemetry when a deferred background co-purchase refresh fails", async () => {
    const failingPool = {
      connect: async () => {
        throw Object.assign(new Error("canceling statement due to lock timeout"), {
          code: "55P03",
        });
      },
    } as unknown as Parameters<typeof backgroundCopurchaseRefresh>[0];

    const seen: Array<{ tenantId: string; errorName: string; errorCode: string | null }> = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const schedule = backgroundCopurchaseRefresh(failingPool, {
        onError: (failure) => seen.push(failure),
      });
      schedule("01960000-0000-7000-8000-000000000001", 100);
      await vi.waitFor(() => {
        expect(seen).toHaveLength(1);
      });
      expect(seen[0]).toEqual({
        tenantId: "01960000-0000-7000-8000-000000000001",
        errorName: "Error",
        errorCode: "55P03",
      });
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(String(warn.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(logged).toEqual({
        event: "copurchase_deferred_refresh_failed",
        tenantId: "01960000-0000-7000-8000-000000000001",
        errorName: "Error",
        errorCode: "55P03",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    {
      phase: "redaction",
      writer: "dual scope",
      redactionFirst: true,
      mode: "dual" as const,
      shop: "4099",
    },
    {
      phase: "redaction",
      writer: "legacy scope",
      redactionFirst: true,
      mode: "legacy" as const,
      shop: "4100",
    },
    {
      phase: "ingestion",
      writer: "dual scope",
      redactionFirst: false,
      mode: "dual" as const,
      shop: "4101",
    },
    {
      phase: "ingestion",
      writer: "legacy scope",
      redactionFirst: false,
      mode: "legacy" as const,
      shop: "4102",
    },
  ])(
    "commits a $writer receipt batch when $phase takes the redaction lock first",
    async ({ redactionFirst, mode, shop }) => {
      const { tenantId } = await provisionPilotTenant(db.pool, shop);
      const gid = (id: string) => "gid://shopify/Order/" + id;
      const erasedId = "990011";
      const excludedId = "990019";
      const starter = order({ orderId: gid("990010") });
      const delivery = (id: string, product: string, currencyCode: string, subtotalCents: number) =>
        order({
          orderId: gid(id),
          currencyCode,
          subtotalCents,
          cartToken: "cart-" + id,
          checkoutToken: "checkout-" + id,
          orderToken: "order-" + id,
          lines: ["X", product].map((p) => ({ productId: P(p), variantId: V(p), quantity: 1 })),
        });
      const erased = delivery(erasedId, "R", "USD", 3100);
      const eligible = [delivery("990012", "A", "CAD", 4200), delivery("990013", "B", "GBP", 5300)];
      const candidates = [erased, ...eligible];
      const batch = [...candidates, order({ orderId: gid(excludedId) })];
      const tenant = parseTenantKey({
        kind: "shop",
        host: "shopify",
        deployment: "shopify",
        shopId: shop,
      });
      if (!tenant.ok) throw new Error("Invalid test shop: " + shop);
      const redactRequest = (id: string) =>
        ({
          kind: "customer_redact",
          tenant: tenant.value,
          webhookId: "redact-" + id,
          receivedAt: NOW,
          customerId: "9001",
          ordersToRedact: [id],
        }) satisfies Parameters<ReturnType<typeof createConvertCustomerRedactHandler>>[0];

      const seedLinks = (orders: OrderCreated[]) =>
        withTenantTransaction(db.pool, tenantId, async (client) => {
          for (const entry of orders) {
            await client.query(
              "insert into convert.post_purchase_changeset_ledger" +
                " (workspace_id, reference_id, funnel_key, step_key) values ($1, $2, 'f', 's')",
              [tenantId, entry.checkoutToken],
            );
            await client.query(
              "insert into convert.post_purchase_funnel_state" +
                " (workspace_id, reference_id, funnel_key, current_step_key, step_started_at)" +
                " values ($1, $2, 'f', 's', now())",
              [tenantId, entry.orderToken],
            );
          }
        });
      const expectLinks = (entries: [OrderCreated, string | null][]) =>
        withTenantTransaction(db.pool, tenantId, async (client) => {
          const ledger = await client.query(
            "select reference_id, order_id from convert.post_purchase_changeset_ledger order by 1",
          );
          const funnel = await client.query(
            "select reference_id, order_id from convert.post_purchase_funnel_state order by 1",
          );
          const expected = (token: "checkoutToken" | "orderToken") =>
            entries
              .map(([entry, orderId]) => ({ reference_id: entry[token]!, order_id: orderId }))
              .toSorted((a, b) => a.reference_id.localeCompare(b.reference_id));
          expect(ledger.rows).toEqual(expected("checkoutToken"));
          expect(funnel.rows).toEqual(expected("orderToken"));
        });
      const linked: [OrderCreated, string | null][] = eligible.map((entry) => [
        entry,
        entry.orderId,
      ]);
      const expectMatrix = async (includesErased: boolean) => {
        const rows = await matrix(tenantId);
        const products = includesErased ? ["A", "B", "R"] : ["A", "B"];
        expect(rows.counter).toEqual([
          {
            order_count: products.length + 1,
            next_copurchase_refresh_at_order: products.length + 2,
            copurchase_rebuild_required: false,
          },
        ]);
        const counts = [...products.map((id) => [id, 1] as const), ["X", products.length] as const];
        expect(rows.products).toEqual(
          counts.map(([id, count]) => ({ product_id: P(id), order_count: count })),
        );
        expect(rows.variants).toEqual(
          counts.map(([id, count]) => ({ variant_id: V(id), order_count: count })),
        );
        const edge = (source: string, target: string, confidence: number) => ({
          source_product_id: P(source),
          target_product_id: P(target),
          target_variant_id: V(target),
          cooccurrence_count: 1,
          support: 1 / (products.length + 1),
          confidence,
          lift: (products.length + 1) / products.length,
        });
        expect(rows.edges).toEqual([
          ...products.map((id) => edge(id, "X", 1)),
          ...products.map((id) => edge("X", id, 1 / products.length)),
        ]);
        return rows;
      };

      await createConvertCustomerRedactHandler({
        pool: db.pool,
        resolveTenantId: async () => tenantId,
      })(redactRequest(excludedId));
      await seedLinks(candidates);
      for (const entry of candidates) {
        await exposeCart(db, tenantId, entry.cartToken!, "control", true, entry.currencyCode);
      }

      const starterGate = orderTransactionGate();
      const batchGate = orderTransactionGate();
      const redactGate = orderTransactionGate();
      const writer = observeOrderWriter(db.pool, {
        mode,
        async afterCommit(transaction) {
          if (transaction.receipt?.submitted[0] === starter.orderId)
            await starterGate.pause(transaction);
        },
        async beforeCommit(transaction) {
          if (!redactionFirst && transaction.receipt?.shape === "batch")
            await batchGate.pause(transaction);
        },
      });
      const redactor = observeOrderWriter(db.pool, {
        mode: mode === "legacy" ? "dual" : "legacy",
        beforeCommit: redactGate.pause,
      });
      const erase = createConvertCustomerRedactHandler({
        pool: redactor.pool,
        resolveTenantId: async () => tenantId,
      });
      const hostPort = createInMemoryHostPort();
      const ingest = (entry: OrderCreated) =>
        consumeOrderCreated(
          { pool: writer.pool, hostPort, subjectHashKey: SUBJECT_KEY },
          tenantId,
          entry,
        );
      const waitForAdvisoryWaiter = (holder: number, waiter: () => number | undefined) =>
        vi.waitFor(
          async () => {
            const pid = waiter();
            expect(pid).toBeDefined();
            expect(pid).not.toBe(holder);
            const waiting = await db.pool.query(
              "select 1 from pg_locks where pid = $1 and locktype = 'advisory' and not granted" +
                " and $2 = any(pg_blocking_pids(pid))",
              [pid, holder],
            );
            expect(waiting.rowCount).toBe(1);
          },
          { timeout: 3_000, interval: 10 },
        );

      const started = ingest(starter);
      let deliveries: Promise<Awaited<ReturnType<typeof ingest>>[]> | undefined;
      let redaction: ReturnType<typeof erase> | undefined;
      const processed = { status: "processed", edgesUpdated: 2, attributed: 1, rejectedClaims: 0 };
      const ignored = { status: "ignored_redacted_order" };
      try {
        // Queue the actual batch behind a committed scalar before either contender can start it.
        await starterGate.wait(started);
        if (redactionFirst) {
          redaction = erase(redactRequest(erasedId));
          const redactorPid = await redactGate.wait(redaction);
          deliveries = Promise.all(batch.map(ingest));
          starterGate.release();
          await waitForAdvisoryWaiter(redactorPid, () => writer.transactions[1]?.pid);
        } else {
          deliveries = Promise.all(batch.map(ingest));
          starterGate.release();
          const writerPid = await batchGate.wait(deliveries);
          redaction = erase(redactRequest(erasedId));
          await waitForAdvisoryWaiter(writerPid, () => redactor.transactions[0]?.pid);
          batchGate.release();
          await redactGate.wait(redaction);
          await expectMatrix(true);
          await expectLinks([[erased, erased.orderId], ...linked]);
        }
        redactGate.release();
        expect(await redaction).toEqual({ deletedRows: redactionFirst ? 0 : 4 });
        expect(await started).toEqual({
          status: "processed",
          edgesUpdated: 0,
          attributed: 0,
          rejectedClaims: 0,
        });
        expect(await deliveries).toEqual([
          redactionFirst ? ignored : processed,
          processed,
          processed,
          ignored,
        ]);
      } finally {
        starterGate.release();
        batchGate.release();
        redactGate.release();
        await Promise.allSettled([started, deliveries, redaction]);
      }
      expectCommittedReceipts(writer.transactions, ["scalar", "batch"]);
      expect(writer.transactions.map(({ scope }) => scope)).toEqual(
        writer.transactions.map(() => ({
          workspace: mode === "dual" ? tenantId : null,
          legacy: tenantId,
          emitted:
            mode === "dual"
              ? ["app.workspace_id", "app.current_tenant_id"]
              : ["app.current_tenant_id"],
        })),
      );
      expectCommittedReceipts(redactor.transactions, [undefined]);
      const inserted = (redactionFirst ? eligible : candidates).map(({ orderId }) => orderId);
      expect(writer.transactions[1]?.receipt).toEqual({
        shape: "batch",
        arbiter: "workspace_id",
        submitted: inserted,
        inserted,
      });
      await expectLinks(redactionFirst ? [[erased, null], ...linked] : linked);

      if (redactionFirst) {
        await expectMatrix(false);
      } else {
        expect(await matrix(tenantId)).toEqual({
          counter: [
            {
              order_count: 3,
              next_copurchase_refresh_at_order: 4,
              copurchase_rebuild_required: true,
            },
          ],
          products: [],
          variants: [],
          edges: [],
        });
      }

      const expectEvents = async () => {
        const attributed = redactionFirst ? eligible : candidates;
        expect(
          hostPort.events
            .filter(({ eventName }) => eventName === "checkout_experiment_attributed")
            .map(({ properties }) => properties),
        ).toEqual(
          attributed.map((entry) => ({
            experimentKey: EXPERIMENT,
            variantKey: "control",
            holdout: true,
            orderId: entry.orderId,
            attributedRevenueCents: entry.subtotalCents,
            currencyCode: entry.currencyCode,
          })),
        );
        await withTenantTransaction(db.pool, tenantId, async (client) => {
          const events = await client.query(
            "select currency_code, impressions::int, orders_count::int, attributed_revenue_cents::int" +
              " from convert.events_rollup_daily where experiment_key = $1 order by 1",
            [EXPERIMENT],
          );
          expect(events.rows).toEqual(
            [...eligible, erased].map((entry) => ({
              currency_code: entry.currencyCode,
              impressions: 1,
              orders_count: Number(attributed.includes(entry)),
              attributed_revenue_cents: attributed.includes(entry) ? entry.subtotalCents : 0,
            })),
          );
        });
      };
      await expectEvents();

      // Late post-purchase rows must link on a duplicate delivery of an eligible order.
      const late = candidates.map((entry) => ({
        ...entry,
        checkoutToken: "late-" + entry.checkoutToken!,
        orderToken: "late-" + entry.orderToken!,
      }));
      await seedLinks(late);
      const replay = observeOrderWriter(db.pool, { mode: mode === "legacy" ? "dual" : "legacy" });
      const replayOrders = [
        { ...late[0]!, orderId: erasedId },
        ...late,
        order({ orderId: excludedId }),
      ];
      expect(
        await Promise.all(
          replayOrders.map((entry) =>
            consumeOrderCreated(
              { pool: replay.pool, hostPort, subjectHashKey: SUBJECT_KEY },
              tenantId,
              entry,
            ),
          ),
        ),
      ).toEqual([ignored, ignored, { status: "duplicate" }, { status: "duplicate" }, ignored]);
      expectCommittedReceipts(replay.transactions, [undefined, "batch"]);
      expect(replay.transactions[1]?.receipt).toEqual({
        shape: "batch",
        arbiter: "workspace_id",
        submitted: eligible.map(({ orderId }) => orderId),
        inserted: [],
      });
      await expectLinks([
        ...(redactionFirst ? [[erased, null] as [OrderCreated, null]] : []),
        ...linked,
        [late[0]!, null],
        [late[1]!, eligible[0]!.orderId],
        [late[2]!, eligible[1]!.orderId],
      ]);

      const rebuilt = await expectMatrix(false);
      await withTenantTransaction(db.pool, tenantId, (client) =>
        rebuildCopurchaseMatrix(client, tenantId),
      );
      expect(await matrix(tenantId)).toEqual(rebuilt);
      await expectEvents();
      await withTenantTransaction(db.pool, tenantId, async (client) => {
        const receipts = await client.query(
          "select order_id, subtotal_cents::int, currency_code, checkout_token, order_token" +
            " from convert.order_receipts order by 1",
        );
        expect(receipts.rows).toEqual(
          [starter, ...eligible].map((entry) => ({
            order_id: entry.orderId,
            subtotal_cents: entry.subtotalCents,
            currency_code: entry.currencyCode,
            checkout_token: entry.checkoutToken ?? null,
            order_token: entry.orderToken ?? null,
          })),
        );
        const exclusions = await client.query<{ order_id_hash: string }>(
          "select order_id_hash from convert.redacted_orders order by 1",
        );
        const excludedIds = [erasedId, gid(erasedId), excludedId, gid(excludedId)];
        expect(exclusions.rows.map(({ order_id_hash }) => order_id_hash)).toEqual(
          excludedIds.map((id) => createHash("sha256").update(id).digest("hex")).toSorted(),
        );
        const exposures = await client.query(
          "select order_id, (converted_at is not null) as converted, attributed_revenue_cents::int," +
            " attributed_currency_code from convert.experiment_exposures order by order_id nulls last",
        );
        expect(exposures.rows).toEqual([
          ...eligible.map((entry) => ({
            order_id: entry.orderId,
            converted: true,
            attributed_revenue_cents: entry.subtotalCents,
            attributed_currency_code: entry.currencyCode,
          })),
          ...(redactionFirst
            ? [
                {
                  order_id: null,
                  converted: false,
                  attributed_revenue_cents: null,
                  attributed_currency_code: null,
                },
              ]
            : []),
        ]);
      });
    },
  );
});
