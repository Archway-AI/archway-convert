import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { computeExposureHash } from "@archwayai/convert-rules-engine";
import { Secret } from "@archwayai/host-kit";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  bumpTenantOrderCounterBatch,
  consumeOrderCreated,
  hashCartToken,
  rebuildCopurchaseMatrix,
  recordExposure,
  recordExposuresBatchDetailed,
  runDeferredCopurchaseRefresh,
  type OrderConsumeResult,
  type OrderCreated,
} from "../src/index.ts";
import { createInMemoryHostPort } from "../src/testing.ts";
import { provisionPilotTenant } from "./support/pg.ts";

const SUBJECT_KEY = new Secret("subject-hash-key-for-tests-0123456789");
const EXPERIMENT = "exp_thank_you_monetize_v1";
const TREATMENT = "monetize_upsell";
const HOLDOUT = "control";
const SURFACE = "thank_you";
const SLOT = "thank_you_after_details";
const P = (n: string): string => `gid://shopify/Product/${n}`;
const V = (n: string): string => `gid://shopify/ProductVariant/${n}`;
const NOW = new Date();
const TODAY = NOW.toISOString().slice(0, 10);

/** Orders already ingested before the burst: enough to put the tenant past the inline-refresh limit. */
const SEEDED_ORDERS = 199;

type Line = readonly [product: string, variant: string];

interface Delivery {
  readonly id: string;
  readonly lines: readonly Line[];
  readonly subtotalCents: number;
  readonly cartToken?: string;
  readonly claims?: Readonly<Record<string, string>>;
}

function toOrder(delivery: Delivery): OrderCreated {
  return {
    orderId: `gid://shopify/Order/${delivery.id}`,
    cartToken: delivery.cartToken,
    subtotalCents: delivery.subtotalCents,
    currencyCode: "USD",
    orderedAt: NOW,
    lines: delivery.lines.map(([product, variant]) => ({
      productId: P(product),
      variantId: V(variant),
      quantity: 1,
    })),
    checkoutExperiments: delivery.claims ?? {},
  };
}

const PRODUCT_CYCLE = ["A", "B", "C", "D", "E"] as const;

/** Three overlapping products, so every unique delivery adds 3 x 2 ordered pairs. */
function uniqueDelivery(index: number): Delivery {
  return {
    id: `u${index}`,
    subtotalCents: 1000 + index,
    lines: [0, 1, 2].map((offset) => {
      const product = PRODUCT_CYCLE[(index + offset) % PRODUCT_CYCLE.length]!;
      return [product, product.toLowerCase()] as Line;
    }),
  };
}

/**
 * The burst every run replays in this exact order: unique orders, two orders whose shared target variant belongs
 * to different products, the attributed and claimed orders, and re-deliveries of three earlier order ids.
 */
const BURST: readonly Delivery[] = [
  ...Array.from({ length: 33 }, (_, index) => uniqueDelivery(index)),
  // The (C -> vm) edge is written by both, so its target product is the later delivery's: M2.
  { id: "x1", subtotalCents: 2000, lines: [["M1", "vm"] as Line, ["C", "c"] as Line] },
  { id: "x2", subtotalCents: 2100, lines: [["M2", "vm"] as Line, ["C", "c"] as Line] },
  ...["t1", "t2", "t3", "t4", "t5"].map((token): Delivery => ({
    id: `o-${token}`,
    subtotalCents: 9000,
    cartToken: token,
    claims: { [EXPERIMENT]: TREATMENT },
    lines: [
      ["A", "a"],
      ["B", "b"],
    ],
  })),
  // Two orders of one cart token: the first consumes the exposure, the second finds nothing left.
  { id: "o-t6-first", subtotalCents: 9000, cartToken: "t6", lines: [["A", "a"] as Line] },
  { id: "o-t6-second", subtotalCents: 7000, cartToken: "t6", lines: [["A", "a"] as Line] },
  ...["h1", "h2", "h3", "h4"].map((token): Delivery => ({
    id: `o-${token}`,
    subtotalCents: 4000,
    cartToken: token,
    lines: [["A", "a"]],
  })),
  // The server bucketed this cart into the holdout; the claimed treatment is rejected and nothing is attributed.
  {
    id: "o-liar",
    subtotalCents: 100_000,
    cartToken: "liar",
    claims: { [EXPERIMENT]: TREATMENT },
    lines: [["A", "a"]],
  },
  uniqueDelivery(3),
  uniqueDelivery(17),
  // Already ingested long before the burst.
  { id: "seed-7", subtotalCents: 1000, lines: [["S3", "s3"] as Line] },
];

const NEW_ORDERS = 47;
const DUPLICATE_ORDERS = BURST.length - NEW_ORDERS;

interface EdgeRow {
  source_product_id: string;
  target_product_id: string;
  target_variant_id: string;
  cooccurrence_count: number;
}

interface MetricRow extends EdgeRow {
  support: number;
  confidence: number;
  lift: number;
}

function exceptTargetProduct(row: MetricRow): Omit<MetricRow, "target_product_id"> {
  return {
    source_product_id: row.source_product_id,
    target_variant_id: row.target_variant_id,
    cooccurrence_count: row.cooccurrence_count,
    support: row.support,
    confidence: row.confidence,
    lift: row.lift,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const countsOnly = (rows: readonly EdgeRow[]) =>
  rows.map(({ source_product_id, target_variant_id, cooccurrence_count }) => ({
    source_product_id,
    target_variant_id,
    cooccurrence_count,
  }));

describe("concurrent ORDERS_CREATE ingestion matches one-at-a-time ingestion exactly (PG18)", () => {
  let db: TestDb;
  const hostPort = createInMemoryHostPort();
  let acquires = 0;

  const deps = (
    scheduleCopurchaseRefresh?: (tenantId: string, orderCount: number) => void,
  ): Parameters<typeof consumeOrderCreated>[0] => ({
    pool: db.pool,
    hostPort,
    subjectHashKey: SUBJECT_KEY,
    ...(scheduleCopurchaseRefresh ? { scheduleCopurchaseRefresh } : {}),
  });

  beforeAll(async () => {
    db = await createTestDb(8);
    // One checkout per tenant transaction: the count of transactions the orders of a run cost.
    db.pool.on("acquire", () => {
      acquires += 1;
    });
  });

  afterAll(async () => {
    await db.drop();
  });

  /** A tenant with `SEEDED_ORDERS` receipts, an exact co-purchase matrix, and the burst's exposures recorded. */
  async function seedTenant(shopId: string): Promise<string> {
    const { tenantId } = await provisionPilotTenant(db.pool, shopId);
    await withTenantTransaction(db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         select $1, 'gid://shopify/Order/seed-' || n,
                jsonb_build_array(
                  jsonb_build_object('productId', $2 || 'S' || (n % 4), 'variantId', $3 || 's' || (n % 4)),
                  jsonb_build_object('productId', $2 || 'A', 'variantId', $3 || 'a')
                ),
                1000, 'USD', now()
         from generate_series(1, $4::int) n`,
        [tenantId, "gid://shopify/Product/", "gid://shopify/ProductVariant/", SEEDED_ORDERS],
      );
      await rebuildCopurchaseMatrix(client, tenantId);
      // A tenant that last crossed a threshold at order 100 waits for order 200: the burst crosses it once.
      await client.query(
        "update convert.tenant_order_counters set next_copurchase_refresh_at_order = 200 where workspace_id = $1",
        [tenantId],
      );
      for (const [token, variant, holdout] of [
        ...["t1", "t2", "t3", "t4", "t5", "t6"].map((t) => [t, TREATMENT, false] as const),
        ...["h1", "h2", "h3", "h4", "h5", "h6"].map((h) => [h, HOLDOUT, true] as const),
        ["liar", HOLDOUT, true] as const,
      ]) {
        await recordExposure(client, tenantId, {
          experimentKey: EXPERIMENT,
          experimentId: null,
          variantKey: variant,
          isHoldout: holdout,
          exposureHash: computeExposureHash(SUBJECT_KEY.reveal(), tenantId, EXPERIMENT, token),
          cartTokenHash: hashCartToken(SUBJECT_KEY, tenantId, token),
          orderId: null,
          surface: SURFACE,
          slot: SLOT,
          currencyCode: "USD",
          subtotalCents: 4000,
        });
      }
    });
    return tenantId;
  }

  const counter = async (tenantId: string) =>
    (
      await db.pool.query<{ order_count: string; next: string }>(
        `select order_count::text, next_copurchase_refresh_at_order::text as next
         from convert.tenant_order_counters where workspace_id = $1`,
        [tenantId],
      )
    ).rows[0];

  const receiptCount = async (tenantId: string) =>
    Number(
      (
        await db.pool.query<{ n: string }>(
          "select count(*)::text as n from convert.order_receipts where workspace_id = $1",
          [tenantId],
        )
      ).rows[0]?.n,
    );

  const edges = async (tenantId: string): Promise<EdgeRow[]> =>
    (
      await db.pool.query<EdgeRow>(
        `select source_product_id, target_product_id, target_variant_id, cooccurrence_count
         from convert.copurchase_edges where workspace_id = $1
         order by source_product_id, target_variant_id`,
        [tenantId],
      )
    ).rows;

  const metrics = async (tenantId: string): Promise<MetricRow[]> =>
    (
      await db.pool.query<MetricRow>(
        `select source_product_id, target_product_id, target_variant_id, cooccurrence_count,
                support, confidence, lift
         from convert.copurchase_edges where workspace_id = $1
         order by source_product_id, target_variant_id`,
        [tenantId],
      )
    ).rows;

  const counts = async (tenantId: string) => ({
    products: (
      await db.pool.query<{ product_id: string; order_count: string }>(
        `select product_id, order_count::text from convert.copurchase_product_counts
         where workspace_id = $1 order by product_id`,
        [tenantId],
      )
    ).rows,
    variants: (
      await db.pool.query<{ variant_id: string; order_count: string }>(
        `select variant_id, order_count::text from convert.copurchase_variant_counts
         where workspace_id = $1 order by variant_id`,
        [tenantId],
      )
    ).rows,
  });

  const rollups = async (tenantId: string) =>
    (
      await db.pool.query<{
        variant_key: string;
        surface: string;
        slot: string;
        impressions: string;
        orders_count: string;
        attributed_revenue_cents: string;
        incremental_revenue_cents: string;
      }>(
        `select variant_key, surface, slot, impressions::text, orders_count::text,
                attributed_revenue_cents::text, incremental_revenue_cents::text
         from convert.events_rollup_daily
         where workspace_id = $1 and experiment_key = $2 and rollup_date = $3
         order by variant_key`,
        [tenantId, EXPERIMENT, TODAY],
      )
    ).rows;

  const attributedEvents = (tenantId: string) =>
    hostPort.events
      .filter((e) => e.eventName === "checkout_experiment_attributed" && e.tenantId === tenantId)
      .map((e) => e.properties);

  it("ingests 50 concurrent deliveries in one group commit with the one-at-a-time result, row for row", async () => {
    const reference = await seedTenant("7001");
    const batched = await seedTenant("7002");

    const scheduled: Array<{ tenantId: string; orderCount: number }> = [];
    const schedule = (tenantId: string, orderCount: number): void => {
      scheduled.push({ tenantId, orderCount });
    };

    // One at a time: the reference semantics, one transaction per delivery.
    const before = acquires;
    const sequential: OrderConsumeResult[] = [];
    for (const delivery of BURST) {
      sequential.push(await consumeOrderCreated(deps(schedule), reference, toOrder(delivery)));
    }
    const sequentialTransactions = acquires - before;

    // All at once: the same deliveries, in the same order, through the group commit.
    const batchedStart = acquires;
    const settled = await Promise.allSettled(
      BURST.map((delivery) => consumeOrderCreated(deps(schedule), batched, toOrder(delivery))),
    );
    const batchedTransactions = acquires - batchedStart;

    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    const concurrent = settled.map((s) =>
      s.status === "fulfilled" ? s.value : { status: "rejected" as const },
    );
    expect(concurrent).toEqual(sequential);
    expect(concurrent.filter((r) => r.status === "processed")).toHaveLength(NEW_ORDERS);
    expect(concurrent.filter((r) => r.status === "duplicate")).toHaveLength(DUPLICATE_ORDERS);

    // 50 deliveries, one solo flush and one spliced batch: the point of the change.
    expect(sequentialTransactions).toBe(BURST.length);
    expect(batchedTransactions).toBeLessThanOrEqual(3);
    expect(batchedTransactions).toBeGreaterThanOrEqual(2);

    expect(await receiptCount(batched)).toBe(SEEDED_ORDERS + NEW_ORDERS);
    expect(await receiptCount(reference)).toBe(SEEDED_ORDERS + NEW_ORDERS);
    // 199 + 47 orders, with the threshold moved on from 200 exactly once.
    expect(await counter(batched)).toEqual({ order_count: "246", next: "300" });
    expect(await counter(batched)).toEqual(await counter(reference));
    expect(scheduled.filter((s) => s.tenantId === batched)).toHaveLength(1);
    expect(scheduled.filter((s) => s.tenantId === reference)).toHaveLength(1);

    expect(await counts(batched)).toEqual(await counts(reference));
    const batchedEdges = await edges(batched);
    expect(batchedEdges).toEqual(await edges(reference));
    // Two orders paired product C with variant vm; the later delivery's product is the edge's.
    expect(batchedEdges).toContainEqual({
      source_product_id: P("C"),
      target_product_id: P("M2"),
      target_variant_id: V("vm"),
      cooccurrence_count: 2,
    });

    // Holdout baseline 16,000 / 7 impressions; treatment incremental = 54,000 - 6 x 16,000 / 7.
    expect(await rollups(batched)).toEqual([
      {
        variant_key: HOLDOUT,
        surface: SURFACE,
        slot: SLOT,
        impressions: "7",
        orders_count: "4",
        attributed_revenue_cents: "16000",
        incremental_revenue_cents: "0",
      },
      {
        variant_key: TREATMENT,
        surface: SURFACE,
        slot: SLOT,
        impressions: "6",
        orders_count: "6",
        attributed_revenue_cents: "54000",
        incremental_revenue_cents: String(Math.round(54_000 - (6 * 16_000) / 7)),
      },
    ]);
    expect(await rollups(batched)).toEqual(await rollups(reference));

    expect(attributedEvents(batched)).toEqual(attributedEvents(reference));
    expect(attributedEvents(batched)).toHaveLength(10);
    expect(attributedEvents(batched).filter((p) => p["variantKey"] === HOLDOUT)).toHaveLength(4);

    // The deferred refresh each run asked for: metrics are then exact for every edge, not only touched ones.
    await runDeferredCopurchaseRefresh(db.pool, reference);
    await runDeferredCopurchaseRefresh(db.pool, batched);
    const batchedMetrics = await metrics(batched);
    expect(batchedMetrics).toEqual(await metrics(reference));

    const { products, variants } = await counts(batched);
    const productOrders = new Map(products.map((p) => [p.product_id, Number(p.order_count)]));
    const variantOrders = new Map(variants.map((v) => [v.variant_id, Number(v.order_count)]));
    const total = SEEDED_ORDERS + NEW_ORDERS;
    for (const edge of batchedMetrics) {
      const source = productOrders.get(edge.source_product_id)!;
      const target = variantOrders.get(edge.target_variant_id)!;
      expect(edge.support, edge.source_product_id).toBeCloseTo(
        Math.min(1, edge.cooccurrence_count / total),
        12,
      );
      expect(edge.confidence, edge.source_product_id).toBeCloseTo(
        Math.min(1, edge.cooccurrence_count / source),
        12,
      );
      expect(edge.lift, edge.source_product_id).toBeCloseTo(
        (edge.cooccurrence_count * total) / (source * target),
        12,
      );
    }

    // Ground truth: rebuilding the matrix from the receipts changes no count the burst wrote. Only the edge's
    // target product can move, because a rebuild picks the lowest paired product instead of the last writer's.
    const beforeRebuild = batchedMetrics.map(exceptTargetProduct);
    await withTenantTransaction(db.pool, batched, (client) =>
      rebuildCopurchaseMatrix(client, batched),
    );
    expect((await metrics(batched)).map(exceptTargetProduct)).toEqual(beforeRebuild);
    expect(await counts(batched)).toEqual({ products, variants });

    const deadlocks = await db.pool.query<{ deadlocks: string }>(
      "select deadlocks::text from pg_stat_database where datname = current_database()",
    );
    expect(deadlocks.rows[0]?.deadlocks).toBe("0");
  }, 120_000);

  it("lets healthy peers of a failing order commit, each with its own result", async () => {
    const tenantId = await seedTenant("7003");
    const good = (id: string): Delivery => ({
      id,
      subtotalCents: 1500,
      lines: [
        ["A", "a"],
        ["B", "b"],
      ],
    });
    // A negative subtotal fails the order_receipts check constraint, so the whole batch rolls back.
    const poisoned: Delivery = { id: "bad", subtotalCents: -1, lines: [["A", "a"] as Line] };

    const before = acquires;
    const settled = await Promise.allSettled([
      consumeOrderCreated(deps(), tenantId, toOrder(good("ok0"))),
      consumeOrderCreated(deps(), tenantId, toOrder(good("ok1"))),
      consumeOrderCreated(deps(), tenantId, toOrder(poisoned)),
      consumeOrderCreated(deps(), tenantId, toOrder(good("ok2"))),
      consumeOrderCreated(deps(), tenantId, toOrder(good("ok3"))),
    ]);
    const transactions = acquires - before;

    expect(settled.map((s) => s.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") expect(outcome.value.status).toBe("processed");
    }
    // The first order flushes alone, the other four batch, that batch rolls back, and each of them retries alone.
    expect(transactions).toBe(6);
    expect(await receiptCount(tenantId)).toBe(SEEDED_ORDERS + 4);
    expect(await counter(tenantId)).toMatchObject({ order_count: String(SEEDED_ORDERS + 4) });
  });

  it("commits the next order while a committed order's analytics webhook is still pending", async () => {
    const tenantId = await seedTenant("7004");
    const slowPort = createInMemoryHostPort();
    const emit = slowPort.emitAnalyticsEvent.bind(slowPort);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    slowPort.emitAnalyticsEvent = async (event) => {
      await gate;
      return emit(event);
    };
    const slowDeps = { ...deps(), hostPort: slowPort };
    const lines: readonly Line[] = [
      ["A", "a"],
      ["B", "b"],
    ];

    // Attributed to the t1 exposure, so its settlement waits on the gated webhook.
    const first = consumeOrderCreated(
      slowDeps,
      tenantId,
      toOrder({ id: "slow", subtotalCents: 1200, cartToken: "t1", lines }),
    );
    for (let i = 0; i < 200 && (await receiptCount(tenantId)) < SEEDED_ORDERS + 1; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await receiptCount(tenantId)).toBe(SEEDED_ORDERS + 1);

    const next = consumeOrderCreated(
      slowDeps,
      tenantId,
      toOrder({ id: "next", subtotalCents: 1300, lines }),
    );
    const timedOut = Symbol("timed out");
    const raced = await Promise.race([
      next,
      new Promise((resolve) => setTimeout(() => resolve(timedOut), 2000)),
    ]);
    expect(raced).toMatchObject({ status: "processed", attributed: 0 });

    open();
    expect(await first).toMatchObject({ status: "processed", attributed: 1 });
    expect(
      slowPort.events.filter((e) => e.eventName === "checkout_experiment_attributed"),
    ).toHaveLength(1);
    expect(await receiptCount(tenantId)).toBe(SEEDED_ORDERS + 2);
  });

  // ---- Review R2 regressions ----

  /** Receipts inserted directly (no co-purchase matrix, no counter row), as after a lost counter. */
  async function insertReceipts(tenantId: string, from: number, to: number): Promise<void> {
    await withTenantTransaction(db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         select $1, 'gid://shopify/Order/r-' || n, '[]'::jsonb, 1000, 'USD', now()
         from generate_series($2::int, $3::int) n`,
        [tenantId, from, to],
      );
      await client.query("delete from convert.tenant_order_counters where workspace_id = $1", [
        tenantId,
      ]);
    });
  }

  it("[P1] settles every order of a batch while one order's analytics sink never answers", async () => {
    const tenantId = await seedTenant("7101");
    const stallingPort = createInMemoryHostPort();
    const emit = stallingPort.emitAnalyticsEvent.bind(stallingPort);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const STALLED = "gid://shopify/Order/r2-stalled";
    stallingPort.emitAnalyticsEvent = async (event) => {
      if (event.properties["orderId"] === STALLED) await gate;
      return emit(event);
    };
    const stallDeps = { ...deps(), hostPort: stallingPort };
    const lines: readonly Line[] = [["A", "a"]];
    const consume = (delivery: Delivery) =>
      consumeOrderCreated(stallDeps, tenantId, toOrder(delivery));

    // The first delivery flushes alone; the next four queue behind it and commit as one batch, stalled order first.
    const blocker = consume({ id: "r2-blocker", subtotalCents: 1000, lines });
    const stalled = consume({ id: "r2-stalled", subtotalCents: 1100, cartToken: "t1", lines });
    const attributed = consume({ id: "r2-attr", subtotalCents: 1200, cartToken: "t2", lines });
    const plain = consume({ id: "r2-plain", subtotalCents: 1300, lines });
    const duplicate = consume({ id: "r2-plain", subtotalCents: 1300, lines });

    const timedOut = Symbol("timed out");
    const within = <T>(promise: Promise<T>, ms: number) =>
      Promise.race([promise, sleep(ms).then(() => timedOut)]);
    expect(await within(blocker, 5000)).toMatchObject({ status: "processed", attributed: 0 });
    expect(await within(Promise.all([attributed, plain, duplicate]), 2000)).toEqual([
      expect.objectContaining({ status: "processed", attributed: 1 }),
      expect.objectContaining({ status: "processed", attributed: 0 }),
      { status: "duplicate" },
    ]);
    // Only the stalled order itself still waits on its sink.
    expect(await within(stalled, 50)).toBe(timedOut);
    expect(await receiptCount(tenantId)).toBe(SEEDED_ORDERS + 4);

    open();
    expect(await stalled).toMatchObject({ status: "processed", attributed: 1 });
    expect(
      stallingPort.events
        .filter((e) => e.eventName === "checkout_experiment_attributed")
        .map((e) => e.properties["orderId"])
        .toSorted(),
    ).toEqual(["gid://shopify/Order/r2-attr", STALLED]);
  });

  it("[P1] attribution and a render batch lock rollup rows in one order: no deadlock, no timeout", async () => {
    const tenantId = await seedTenant("7102");
    const exposure = (variantKey: string, isHoldout: boolean, token: string) => ({
      experimentKey: EXPERIMENT,
      experimentId: null,
      variantKey,
      isHoldout,
      exposureHash: computeExposureHash(SUBJECT_KEY.reveal(), tenantId, EXPERIMENT, token),
      cartTokenHash: hashCartToken(SUBJECT_KEY, tenantId, token),
      orderId: null,
      surface: SURFACE,
      slot: SLOT,
      currencyCode: "USD",
      subtotalCents: 4000,
    });
    const deadlocksBefore = Number(
      (
        await db.pool.query<{ deadlocks: string }>(
          "select deadlocks::text from pg_stat_database where datname = current_database()",
        )
      ).rows[0]?.deadlocks,
    );
    const before = await rollups(tenantId);

    // A render batch holds the earlier variant's rollup row (control) and, a moment later, needs the later one
    // (monetize_upsell): the order one `recordExposuresBatchDetailed` statement locks them in.
    let heldEarlier!: () => void;
    const earlierHeld = new Promise<void>((resolve) => {
      heldEarlier = resolve;
    });
    const render = withTenantTransaction(
      db.pool,
      tenantId,
      async (client) => {
        await recordExposuresBatchDetailed(client, tenantId, [
          exposure(HOLDOUT, true, "r2-render-h"),
        ]);
        heldEarlier();
        await sleep(600);
        await recordExposuresBatchDetailed(client, tenantId, [
          exposure(TREATMENT, false, "r2-render-t"),
        ]);
      },
      { statementTimeoutMs: 10_000 },
    );
    await earlierHeld;
    // Attribution converts a treatment (later variant) exposure, then refreshes the day's lift over both variants.
    const attribution = consumeOrderCreated(
      deps(),
      tenantId,
      toOrder({ id: "r2-lock", subtotalCents: 5000, cartToken: "t1", lines: [["A", "a"]] }),
    );
    const settled = await Promise.allSettled([render, attribution]);
    expect(
      settled.map((s) =>
        s.status === "fulfilled" ? "ok" : String((s.reason as { code?: string }).code),
      ),
    ).toEqual(["ok", "ok"]);
    expect(settled[1]).toMatchObject({ value: { status: "processed", attributed: 1 } });

    const after = await rollups(tenantId);
    const row = (rows: typeof after, variant: string) =>
      rows.find((r) => r.variant_key === variant)!;
    expect(Number(row(after, HOLDOUT).impressions)).toBe(
      Number(row(before, HOLDOUT).impressions) + 1,
    );
    expect(Number(row(after, TREATMENT).impressions)).toBe(
      Number(row(before, TREATMENT).impressions) + 1,
    );
    expect(Number(row(after, TREATMENT).orders_count)).toBe(
      Number(row(before, TREATMENT).orders_count) + 1,
    );
    const deadlocksAfter = Number(
      (
        await db.pool.query<{ deadlocks: string }>(
          "select deadlocks::text from pg_stat_database where datname = current_database()",
        )
      ).rows[0]?.deadlocks,
    );
    expect(deadlocksAfter).toBe(deadlocksBefore);
  }, 30_000);

  it("[P2] counts a co-purchase edge once per order even when two products share its target variant", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "7103");
    const result = await consumeOrderCreated(
      deps(),
      tenantId,
      toOrder({
        id: "r2-shared-variant",
        subtotalCents: 1000,
        lines: [
          ["A", "v1"],
          ["B", "v2"],
          ["C", "v2"],
        ],
      }),
    );
    // A->v2, B->v1, B->v2, C->v1, C->v2: A pairs with v2 once, not once per product carrying it.
    expect(result).toMatchObject({ status: "processed", edgesUpdated: 5 });
    const ingested = await edges(tenantId);
    expect(
      ingested.find((e) => e.source_product_id === P("A") && e.target_variant_id === V("v2")),
    ).toMatchObject({ cooccurrence_count: 1 });
    await withTenantTransaction(db.pool, tenantId, (client) =>
      rebuildCopurchaseMatrix(client, tenantId),
    );
    expect(countsOnly(await edges(tenantId))).toEqual(countsOnly(ingested));
  });

  it("[P2] seeds a missing counter for a multi-order batch on the sequential refresh schedule", async () => {
    const { tenantId: batched } = await provisionPilotTenant(db.pool, "7104");
    const { tenantId: sequential } = await provisionPilotTenant(db.pool, "7105");

    // 99 earlier receipts, no counter row, then two new orders committed in one batch.
    await insertReceipts(batched, 1, 101);
    const bump = await withTenantTransaction(db.pool, batched, (client) =>
      bumpTenantOrderCounterBatch(client, batched, 2),
    );
    expect(bump).toEqual({ orderCount: 101, needsFullRefresh: true });
    expect(await counter(batched)).toEqual({ order_count: "101", next: "200" });

    // The same two orders one at a time: order 100 seeds the row, order 101 bumps it.
    await insertReceipts(sequential, 1, 100);
    await withTenantTransaction(db.pool, sequential, (client) =>
      bumpTenantOrderCounterBatch(client, sequential, 1),
    );
    await withTenantTransaction(db.pool, sequential, async (client) => {
      await client.query(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, 'gid://shopify/Order/r-101', '[]'::jsonb, 1000, 'USD', now())`,
        [sequential],
      );
      await bumpTenantOrderCounterBatch(client, sequential, 1);
    });
    expect(await counter(sequential)).toEqual(await counter(batched));
  });

  const deadlockCount = async () =>
    Number(
      (
        await db.pool.query<{ deadlocks: string }>(
          "select deadlocks::text from pg_stat_database where datname = current_database()",
        )
      ).rows[0]?.deadlocks,
    );

  const exposureFor = (
    tenantId: string,
    variantKey: string,
    subject: string,
    opts: { currencyCode?: string; cartToken?: string } = {},
  ) => ({
    experimentKey: EXPERIMENT,
    experimentId: null,
    variantKey,
    isHoldout: variantKey === HOLDOUT,
    exposureHash: computeExposureHash(SUBJECT_KEY.reveal(), tenantId, EXPERIMENT, subject),
    cartTokenHash: hashCartToken(SUBJECT_KEY, tenantId, opts.cartToken ?? subject),
    orderId: null,
    surface: SURFACE,
    slot: SLOT,
    currencyCode: opts.currencyCode ?? "USD",
    subtotalCents: 4000,
  });

  it("records simultaneous first renders once and keeps the order with both unique indexes", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "7108");
    const orders = Array.from({ length: 8 }, (_, i) => `gid://shopify/Order/${8000 + i}`);
    for (const order of orders) {
      const exposure = exposureFor(tenantId, TREATMENT, order);
      // Release both transactions at the write, after connection checkout and tenant setup.
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      let waiting = 0;
      const render = (orderId: string | null) =>
        withTenantTransaction(db.pool, tenantId, async (client) => {
          if (++waiting === 2) release();
          await ready;
          return recordExposure(client, tenantId, { ...exposure, orderId });
        });
      const results = await Promise.all([render(null), render(order)]);
      expect(results.toSorted()).toEqual([false, true]);
    }
    await withTenantTransaction(db.pool, tenantId, async (client) => {
      const rows = await client.query<{ order_id: string }>(
        "select order_id from convert.experiment_exposures where workspace_id=$1 order by order_id",
        [tenantId],
      );
      expect(rows.rows.map((row) => row.order_id)).toEqual(orders);
      const rollup = await client.query<{ impressions: number }>(
        "select sum(impressions)::int as impressions from convert.events_rollup_daily where workspace_id=$1",
        [tenantId],
      );
      expect(rollup.rows[0]?.impressions).toBe(orders.length);
    });
  });

  /** A render transaction that records `first`, signals, waits, then records `second`: two lock steps, one gap. */
  function staggeredRender(
    tenantId: string,
    first: Parameters<typeof recordExposuresBatchDetailed>[2],
    second: Parameters<typeof recordExposuresBatchDetailed>[2],
  ): { readonly firstHeld: Promise<void>; readonly done: Promise<void> } {
    let signal!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      signal = resolve;
    });
    const done = withTenantTransaction(
      db.pool,
      tenantId,
      async (client) => {
        await recordExposuresBatchDetailed(client, tenantId, first);
        signal();
        await sleep(600);
        await recordExposuresBatchDetailed(client, tenantId, second);
      },
      { statementTimeoutMs: 10_000 },
    );
    return { firstHeld, done };
  }

  const outcome = (s: PromiseSettledResult<unknown>) =>
    s.status === "fulfilled" ? "ok" : String((s.reason as { code?: string }).code);

  it("[P1] an EUR exposure converting in USD waits on a render inserting the day's earlier USD row: no 40P01", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "7106");
    // The later USD rollup row (monetize_upsell) exists; the earlier one (control) does not: the only control
    // exposure so far is in EUR.
    await withTenantTransaction(db.pool, tenantId, async (client) => {
      await recordExposure(client, tenantId, exposureFor(tenantId, TREATMENT, "r3-usd-t"));
      await recordExposure(
        client,
        tenantId,
        exposureFor(tenantId, HOLDOUT, "r3-eur-h", { currencyCode: "EUR" }),
      );
    });
    const deadlocksBefore = await deadlockCount();

    // The render inserts the earlier USD row (control), then, a moment later, needs the later one (monetize_upsell).
    const render = staggeredRender(
      tenantId,
      [exposureFor(tenantId, HOLDOUT, "r3-render-h")],
      [exposureFor(tenantId, TREATMENT, "r3-render-t")],
    );
    await render.firstHeld;
    // Attribution converts the EUR control exposure with a USD order: it writes the control USD row the render
    // has inserted but not committed, and refreshes the day's USD lift over both variants.
    const attribution = consumeOrderCreated(
      deps(),
      tenantId,
      toOrder({ id: "r3-eur", subtotalCents: 5000, cartToken: "r3-eur-h", lines: [["A", "a"]] }),
    );
    const settled = await Promise.allSettled([render.done, attribution]);
    expect(settled.map(outcome)).toEqual(["ok", "ok"]);
    expect(settled[1]).toMatchObject({ value: { status: "processed", attributed: 1 } });

    const usd = (
      await db.pool.query<{ variant_key: string; impressions: string; orders_count: string }>(
        `select variant_key, impressions::text, orders_count::text from convert.events_rollup_daily
         where workspace_id = $1 and experiment_key = $2 and currency_code = 'USD'
         order by variant_key`,
        [tenantId, EXPERIMENT],
      )
    ).rows;
    expect(usd).toEqual([
      { variant_key: HOLDOUT, impressions: "1", orders_count: "1" },
      { variant_key: TREATMENT, impressions: "2", orders_count: "0" },
    ]);
    expect(await deadlockCount()).toBe(deadlocksBefore);
  }, 30_000);

  it("[P1] attribution locks exposures in render order when hash order reverses chronology: no 40P01", async () => {
    const { tenantId } = await provisionPilotTenant(db.pool, "7107");
    const hash = (subject: string) =>
      computeExposureHash(SUBJECT_KEY.reveal(), tenantId, EXPERIMENT, subject);
    // The earlier exposure is the one whose hash sorts later.
    const [early, late] = ["r3-subject-1", "r3-subject-2"].toSorted((a, b) =>
      hash(a) < hash(b) ? 1 : -1,
    ) as [string, string];
    expect(hash(early) > hash(late)).toBe(true);
    // Both subjects carry one cart token, so one order matches both; the earlier exposure wins.
    for (const subject of [early, late]) {
      await withTenantTransaction(db.pool, tenantId, (client) =>
        recordExposure(
          client,
          tenantId,
          exposureFor(tenantId, TREATMENT, subject, { cartToken: "r3-cart" }),
        ),
      );
      await sleep(5);
    }
    const deadlocksBefore = await deadlockCount();

    // A render re-exposes both subjects in hash order: the later exposure's row first, then the earlier one's.
    const render = staggeredRender(
      tenantId,
      [exposureFor(tenantId, TREATMENT, late, { cartToken: "r3-cart" })],
      [exposureFor(tenantId, TREATMENT, early, { cartToken: "r3-cart" })],
    );
    await render.firstHeld;
    const attribution = consumeOrderCreated(
      deps(),
      tenantId,
      toOrder({ id: "r3-hash", subtotalCents: 5000, cartToken: "r3-cart", lines: [["A", "a"]] }),
    );
    const settled = await Promise.allSettled([render.done, attribution]);
    expect(settled.map(outcome)).toEqual(["ok", "ok"]);
    expect(settled[1]).toMatchObject({ value: { status: "processed", attributed: 1 } });

    const converted = (
      await db.pool.query<{ subject_token_hash: string }>(
        `select subject_token_hash from convert.experiment_exposures
         where workspace_id = $1 and converted_at is not null`,
        [tenantId],
      )
    ).rows;
    expect(converted).toEqual([{ subject_token_hash: hash(early) }]);
    expect(await deadlockCount()).toBe(deadlocksBefore);
  }, 30_000);
});
