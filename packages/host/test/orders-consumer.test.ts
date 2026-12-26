import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { computeExposureHash } from "@archwayai/convert-rules-engine";
import { createWebhookReceiver, Secret } from "@archwayai/host-kit";
import { createFakeWorld } from "@archwayai/host-kit/testing";
import { createTestDb, TestPool, type TestDb } from "../../db/test/support/db.ts";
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
  runOrderReceiptRetentionSweep,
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

function order(partial: Partial<OrderCreated> & Pick<OrderCreated, "orderId">): OrderCreated {
  return {
    cartToken: undefined,
    subtotalCents: 5000,
    currencyCode: "USD",
    orderedAt: new Date(Date.now() + 1_000),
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
  surface: "checkout" | "thank_you" = "thank_you",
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
      surface,
      slot: surface === "checkout" ? "after_order_summary" : "thank_you_after_details",
      currencyCode: "USD",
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

  it("applies concurrent deliveries for one tenant without deadlocks or lost counts", async () => {
    const tenantC = (await provisionPilotTenant(db.pool, "1003")).tenantId;
    const products = ["K", "L", "M", "N"];
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        consumeOrderCreated(
          deps(),
          tenantC,
          order({
            orderId: `gid://shopify/Order/c${i}`,
            lines: [products[i % 4]!, products[(i + 1) % 4]!, products[(i + 2) % 4]!].map((p) => ({
              productId: P(p),
              variantId: V(p.toLowerCase()),
              quantity: 1,
            })),
          }),
        ),
      ),
    );
    expect(results.every((r) => r.status === "processed")).toBe(true);
    await withTenantTransaction(db.pool, tenantC, async (client) => {
      const counts = await client.query<{ product_id: string; order_count: number }>(
        "select product_id, order_count::int as order_count from convert.copurchase_product_counts order by product_id",
      );
      expect(counts.rows.map((r) => r.order_count)).toEqual([9, 9, 9, 9]);
      const total = await client.query<{ total: string }>(
        "select sum(cooccurrence_count)::text as total from convert.copurchase_edges",
      );
      // Each order of three distinct products adds 3 x 2 ordered pairs.
      expect(total.rows[0]?.total).toBe(String(12 * 6));
      const support = await client.query<{ bad: string }>(
        `select count(*)::text as bad from convert.copurchase_edges
         where abs(support - cooccurrence_count / 12.0) > 1e-9`,
      );
      expect(support.rows[0]?.bad).toBe("0");
    });
  });

  it.each([
    { shop: "1010", deliveryFirst: true, offsetMs: -5000, attributed: 0 },
    { shop: "1011", deliveryFirst: false, offsetMs: -5000, attributed: 0 },
    { shop: "1012", deliveryFirst: false, offsetMs: 0, attributed: 0 },
    { shop: "1013", deliveryFirst: false, offsetMs: 1000, attributed: 1 },
  ])(
    "uses order time for Thank You credit (delivery first $deliveryFirst, order offset $offsetMs ms)",
    async ({ shop, deliveryFirst, offsetMs, attributed }) => {
      const { tenantId } = await provisionPilotTenant(db.pool, shop);
      const orderId = "gid://shopify/Order/404";
      const cartToken = "cart-order-time";
      const exposureTime = new Date(Date.now() - 60_000);
      const paid = order({
        orderId,
        cartToken,
        orderedAt: new Date(exposureTime.getTime() + offsetMs),
      });
      const deliver = () => consumeOrderCreated(deps(), tenantId, paid);

      if (deliveryFirst)
        expect(await deliver()).toMatchObject({ status: "processed", attributed: 0 });
      await exposeCart(db, tenantId, cartToken, "monetize_upsell", false);
      await withTenantTransaction(db.pool, tenantId, async (client) => {
        await client.query(
          "update convert.experiment_exposures set order_id = $1, exposed_at = $2",
          [orderId, exposureTime],
        );
      });
      if (!deliveryFirst)
        expect(await deliver()).toMatchObject({ status: "processed", attributed });
      expect(await deliver()).toMatchObject({ status: "duplicate" });

      await withTenantTransaction(db.pool, tenantId, async (client) => {
        const outcomes = await client.query(
          `select converted_at, attributed_revenue_cents::int as revenue
             from convert.experiment_exposures where order_id = $1`,
          [orderId],
        );
        expect(outcomes.rows).toEqual([
          {
            converted_at: attributed ? paid.orderedAt : null,
            revenue: attributed ? paid.subtotalCents : null,
          },
        ]);
        const rollup = await client.query(
          "select sum(orders_count)::int as orders from convert.events_rollup_daily where experiment_key = $1",
          [EXPERIMENT],
        );
        expect(rollup.rows).toEqual([{ orders: attributed }]);
      });
    },
  );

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

  it("matches the checkout extension's token when the paid order has a different cart token", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "1050");
    const checkoutToken = "checkout-distinct";
    await exposeCart(db, tenantId, checkoutToken, "control", true, "checkout");
    const paid = order({ orderId: "gid://shopify/Order/501", cartToken: "cart", checkoutToken });
    expect(await consumeOrderCreated(deps(), tenantB, paid)).toMatchObject({ attributed: 0 });
    expect(await consumeOrderCreated(deps(), tenantId, paid)).toMatchObject({
      status: "processed",
      attributed: 1,
    });
    expect(await consumeOrderCreated(deps(), tenantId, paid)).toEqual({ status: "duplicate" });
  });

  it("credits the earliest exposure once per experiment across cart and checkout tokens in a batch", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "1051");
    const checkoutToken = "checkout-first";
    const cartToken = "cart-later";
    await exposeCart(db, tenantId, checkoutToken, "control", true, "checkout");
    await exposeCart(db, tenantId, cartToken, "monetize_upsell", false, "checkout");
    await exposeCart(db, tenantId, "checkout-only", "control", true, "checkout");
    const deliver = (id: number, fields: Partial<OrderCreated>) =>
      consumeOrderCreated(
        deps(),
        tenantId,
        order({ orderId: `gid://shopify/Order/${id}`, ...fields }),
      );
    const results = await Promise.all([
      deliver(502, { orderToken: checkoutToken }),
      deliver(503, { checkoutToken, orderedAt: new Date(0) }),
      deliver(504, { checkoutToken, cartToken }),
      deliver(505, { checkoutToken }),
      deliver(506, { checkoutToken: "checkout-only" }),
    ]);
    expect(results.map((r) => (r.status === "processed" ? r.attributed : r.status))).toEqual([
      0, 0, 1, 0, 1,
    ]);
    const credited = await withTenantTransaction(db.pool, tenantId, async (client) =>
      client.query(
        `select order_id, variant_key from convert.experiment_exposures
          where converted_at is not null order by order_id`,
      ),
    );
    expect(credited.rows).toEqual([
      { order_id: "gid://shopify/Order/504", variant_key: "control" },
      { order_id: "gid://shopify/Order/506", variant_key: "control" },
    ]);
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

  it("expires 13-month-old receipts under the worker role and rejects replays after expiry", async () => {
    const workerPool = new TestPool({
      connectionString: db.connectionString,
      options: "-c role=convert_workflow_worker",
    });
    try {
      const { tenantId } = await provisionPilotTenant(db.pool, "4401");
      const { tenantId: other } = await provisionPilotTenant(db.pool, "4402");
      const deps = {
        pool: db.pool,
        hostPort: createInMemoryHostPort(),
        subjectHashKey: SUBJECT_KEY,
      };
      const ingest = (tenant: string, id: number) =>
        consumeOrderCreated(
          deps,
          tenant,
          order({
            orderId: `gid://shopify/Order/${id}`,
            checkoutToken: `old-checkout-${id}`,
            orderToken: `old-order-${id}`,
            lines: [{ productId: P("1"), variantId: V("1"), quantity: 1 }],
          }),
        );
      for (const tenant of [tenantId, other]) {
        await ingest(tenant, 1);
        await ingest(tenant, 2);
      }
      await db.pool.query(
        `update convert.order_receipts set received_at = now() - interval '13 months' +
           case when tenant_id = $1 and order_id = 'gid://shopify/Order/2'
             then interval '1 hour' else interval '-1 hour' end
         where tenant_id in ($1, $2)`,
        [tenantId, other],
      );
      await db.pool.query(
        `insert into convert.post_purchase_changeset_ledger
         (tenant_id, reference_id, funnel_key, step_key) values ($1, 'old-checkout-1', 'flow', 'step')`,
        [tenantId],
      );
      const grants = await db.pool.query(
        `select has_function_privilege('convert_app', f, 'execute') as app,
                has_function_privilege('convert_workflow_worker', f, 'execute') as worker,
                (select proowner::regrole::text from pg_proc where oid = f::regprocedure) as owner
         from (values ('convert.purge_expired_order_receipts(integer)')) as v(f)`,
      );
      expect(grants.rows).toEqual([{ app: false, worker: true, owner: "convert_retention_owner" }]);
      await expect(
        runOrderReceiptRetentionSweep(workerPool, { batchLimit: 1001 }),
      ).rejects.toMatchObject({ code: "22023" });
      expect(await runOrderReceiptRetentionSweep(workerPool, { batchLimit: 1 })).toBe(3);
      expect(await runOrderReceiptRetentionSweep(workerPool)).toBe(0);
      expect(await ingest(tenantId, 1)).toEqual({ status: "ignored_redacted_order" });
      expect(await ingest(other, 2)).toEqual({ status: "ignored_redacted_order" });
      expect(
        (
          await db.pool.query(
            "select tenant_id, order_id from convert.order_receipts where tenant_id in ($1, $2)",
            [tenantId, other],
          )
        ).rows,
      ).toEqual([{ tenant_id: tenantId, order_id: "gid://shopify/Order/2" }]);
      expect(
        (
          await db.pool.query(
            "select 1 from convert.post_purchase_changeset_ledger where tenant_id = $1",
            [tenantId],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await db.pool.query(
            "select redaction_kind from convert.gdpr_redaction_audit where tenant_id = $1",
            [tenantId],
          )
        ).rows,
      ).toEqual([{ redaction_kind: "retention" }]);
      expect((await matrix(tenantId)).counter).toMatchObject([
        { order_count: 1, copurchase_rebuild_required: true },
      ]);
    } finally {
      await workerPool.end();
    }
  });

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

  it("W1B-P1-01: enforces exclusion visibility across both concurrent PostgreSQL 18 transaction orderings", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "4099");
    const redact = createConvertCustomerRedactHandler({
      pool: db.pool,
      resolveTenantId: async () => tenantId,
    });
    const waitForAdvisoryWaiter = async (holderPid: number): Promise<void> => {
      await vi.waitFor(
        async () => {
          const res = await db.pool.query(
            `select 1
               from pg_locks waiting
               join pg_locks holder
                 on holder.locktype = 'advisory'
                and holder.database = waiting.database
                and holder.classid = waiting.classid
                and holder.objid = waiting.objid
                and holder.objsubid = waiting.objsubid
                and holder.granted
                and holder.pid = $1
              where waiting.locktype = 'advisory'
                and not waiting.granted`,
            [holderPid],
          );
          expect(res.rowCount).toBeGreaterThanOrEqual(1);
        },
        { timeout: 3_000, interval: 10 },
      );
    };

    // Ordering 1: Connection A runs redact_customer_orders (acquiring the advisory lock and
    // inserting the exclusion) and pauses BEFORE COMMIT while Connection B enters commitOrderBatch
    // and blocks on the advisory lock. Once A commits, B MUST take a fresh READ COMMITTED snapshot
    // after lock acquisition, observe the exclusion, return ignored_redacted_order, and write 0 receipts.
    const connA = await db.pool.connect();
    try {
      await connA.query("begin");
      await connA.query("set local role convert_app");
      await connA.query("select set_config('app.current_tenant_id', $1, true)", [tenantId]);
      const pidA = (await connA.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!
        .pid;
      await connA.query("select convert.redact_customer_orders($1::uuid, $2::text[])", [
        tenantId,
        ["990011", "gid://shopify/Order/990011"],
      ]);

      const ingestB = consumeOrderCreated(
        { pool: db.pool, hostPort: createInMemoryHostPort(), subjectHashKey: SUBJECT_KEY },
        tenantId,
        order({
          orderId: "gid://shopify/Order/990011",
          lines: [
            { productId: P("R1"), variantId: V("r1"), quantity: 1 },
            { productId: P("R2"), variantId: V("r2"), quantity: 1 },
          ],
        }),
      );

      await waitForAdvisoryWaiter(pidA);
      await connA.query("commit");

      expect(await ingestB).toEqual({ status: "ignored_redacted_order" });
    } catch (err) {
      await connA.query("rollback").catch(() => {});
      throw err;
    } finally {
      connA.release();
    }

    const afterOrdering1 = await withTenantTransaction(db.pool, tenantId, async (client) => {
      const receipts = await client.query(
        "select order_id from convert.order_receipts where tenant_id = $1 and order_id = $2",
        [tenantId, "gid://shopify/Order/990011"],
      );
      const exclusions = await client.query(
        "select 1 from convert.redacted_orders where tenant_id = $1",
        [tenantId],
      );
      return { receipts: receipts.rowCount, exclusions: exclusions.rowCount };
    });
    expect(afterOrdering1.receipts).toBe(0);
    expect(afterOrdering1.exclusions).toBeGreaterThanOrEqual(2);

    // Ordering 2: Connection B acquires the advisory lock FIRST and inserts an uncommitted receipt,
    // pausing BEFORE COMMIT while Connection A calls redact_customer_orders and blocks on the lock.
    // Once B commits, A acquires the lock, inserts the exclusion, erases the just-committed receipt,
    // and any subsequent replay returns ignored_redacted_order with 0 surviving receipts.
    let pidB = 0;
    let signalReceiptInserted!: () => void;
    const receiptInserted = new Promise<void>((resolve) => {
      signalReceiptInserted = resolve;
    });
    let releaseIngestCommit!: () => void;
    const ingestCommitGate = new Promise<void>((resolve) => {
      releaseIngestCommit = resolve;
    });
    let pausedOnce = false;
    const pausedPool = Object.assign(
      Object.create(Object.getPrototypeOf(db.pool) as object),
      db.pool,
      {
        async connect() {
          const client = await db.pool.connect();
          const origQuery = client.query.bind(client);
          const wrappedClient = Object.assign(
            Object.create(Object.getPrototypeOf(client) as object),
            client,
            {
              query: (async (...args: unknown[]) => {
                const sql = typeof args[0] === "string" ? args[0] : "";
                const result = await (origQuery as (...a: unknown[]) => Promise<unknown>)(...args);
                if (!pausedOnce && sql.includes("insert into convert.order_receipts")) {
                  pausedOnce = true;
                  pidB = (
                    (await origQuery("select pg_backend_pid() as pid")) as {
                      rows: Array<{ pid: number }>;
                    }
                  ).rows[0]!.pid;
                  signalReceiptInserted();
                  await ingestCommitGate;
                }
                return result;
              }) as typeof client.query,
              release: client.release.bind(client),
            },
          );
          return wrappedClient;
        },
      },
    ) as typeof db.pool;

    const ingestFirst = consumeOrderCreated(
      { pool: pausedPool, hostPort: createInMemoryHostPort(), subjectHashKey: SUBJECT_KEY },
      tenantId,
      order({
        orderId: "gid://shopify/Order/990022",
        lines: [
          { productId: P("R3"), variantId: V("r3"), quantity: 1 },
          { productId: P("R4"), variantId: V("r4"), quantity: 1 },
        ],
      }),
    );

    await receiptInserted;
    const redactSecond = redact({
      kind: "customer_redact",
      tenant: { kind: "shop", host: "shopify", deployment: "shopify", shopId: "4099" },
      webhookId: "w-concurrency-order2",
      receivedAt: new Date(),
      customerId: "9002",
      ordersToRedact: ["990022"],
    } as unknown as Parameters<typeof redact>[0]);

    await waitForAdvisoryWaiter(pidB);
    releaseIngestCommit();

    const [firstResult] = await Promise.all([ingestFirst, redactSecond]);
    expect(firstResult).toMatchObject({ status: "processed" });

    const afterOrdering2 = await withTenantTransaction(db.pool, tenantId, (client) =>
      client.query(
        "select order_id from convert.order_receipts where tenant_id = $1 and order_id = $2",
        [tenantId, "gid://shopify/Order/990022"],
      ),
    );
    expect(afterOrdering2.rowCount).toBe(0);

    // A subsequent replay of order 990022 is rejected cleanly by the persisted exclusion.
    const replay = await consumeOrderCreated(
      { pool: db.pool, hostPort: createInMemoryHostPort(), subjectHashKey: SUBJECT_KEY },
      tenantId,
      order({
        orderId: "gid://shopify/Order/990022",
        lines: [{ productId: P("R3"), variantId: V("r3"), quantity: 1 }],
      }),
    );
    expect(replay).toEqual({ status: "ignored_redacted_order" });
  });
});
