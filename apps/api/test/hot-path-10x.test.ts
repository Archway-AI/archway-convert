import { applyProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  assignExperimentBucket,
  type CartLine,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { hashCartToken } from "@archwayai/convert-host";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import {
  activeWorkspace,
  createLinearizableCoalescer,
  createTenantSnapshotCache,
  loadActiveWorkspace,
  readConsistently,
  type WorkspaceSnapshot,
} from "../src/cache.ts";
import { ExposureDedupCache } from "../src/routes/checkout-blocks.ts";
import { catalogNeeds } from "../src/offer-catalog.ts";
import { signPayload } from "../src/signature.ts";
import {
  adminSessions,
  createHarness,
  nowSeconds,
  P,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  V,
  type Harness,
} from "./support/harness.ts";

const EXP = "exp_hot_path";
const SLOT = "thank_you_after_details";
const VARIANTS = [
  { variantKey: "control", weight: 20, isHoldout: true, blockKey: "hold" },
  { variantKey: "treat", weight: 80, isHoldout: false, blockKey: "offer" },
];
const RULE = {
  id: "p1",
  match: "all",
  conditions: [{ type: "cart_contains_product", operator: "all", productIds: [P(1)] }],
  action: { type: "static_variants", variantIds: [V(4)] },
};

const hotProfile = {
  schemaVersion: "1.0.0",
  host: { adapter: "shopify", deployment: "shopify" },
  rulesets: [
    { id: "picks", name: "Picks", rules: [RULE], fallbackAction: { type: "copurchase" } },
    { id: "plain", name: "Plain", rules: [RULE] },
  ],
  experiments: [
    {
      key: EXP,
      name: "Hot path",
      slot: SLOT,
      surface: "thank_you",
      status: "running",
      variants: VARIANTS,
    },
  ],
  blocks: [
    {
      key: "hold",
      surface: "thank_you",
      slot: SLOT,
      blockType: "control_holdout",
      experimentKey: EXP,
      label: "Holdout",
    },
    {
      key: "offer",
      surface: "thank_you",
      slot: SLOT,
      blockType: "upsell_offer",
      experimentKey: EXP,
      rulesetKey: "picks",
      heading: "Picks",
      ctaLabel: "Add",
    },
  ],
};

/** The same experiment, but its offer block runs a ruleset whose primary rule is a gated co-purchase. */
const primaryCopurchaseProfile = {
  ...hotProfile,
  rulesets: [
    {
      id: "primary",
      name: "Primary co-purchase",
      rules: [
        {
          id: "r_personalized_copurchase",
          match: "all",
          conditions: [{ type: "cart_contains_product", operator: "all", productIds: [P(2)] }],
          action: { type: "copurchase" },
        },
      ],
    },
  ],
  blocks: hotProfile.blocks.map((block) =>
    block.blockType === "upsell_offer" ? { ...block, rulesetKey: "primary" } : block,
  ),
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `done` every 2 ms, for at most 200 ms. */
async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await sleep(2);
}

function cartIn(tenantId: string, variantKey: "control" | "treat", label: string): string {
  for (let i = 0; i < 1000; i++) {
    const token = `hp_${label}_${i}`;
    const assignment = assignExperimentBucket({
      tenantSecret: SUBJECT_KEY.reveal(),
      tenantId,
      subjectToken: token,
      experiment: { experimentId: EXP, status: "running", variants: VARIANTS },
    });
    if (assignment.assigned && assignment.variantKey === variantKey) return token;
  }
  throw new Error(`no cart lands in ${variantKey}`);
}

interface PoolSpy {
  readonly log: string[];
  readonly errors: string[];
  /** Milliseconds to hold a query back before sending it. */
  delayBefore: (sql: string) => number;
  /** Milliseconds to hold a query's result back after PostgreSQL answered. */
  delayAfter: (sql: string) => number;
  /** Awaited before a statement is sent. */
  beforeSend: (sql: string, values?: unknown) => Promise<void> | void;
  /** Awaited after PostgreSQL answered, before the caller sees the result. */
  afterResult: (sql: string) => Promise<void> | void;
  /** Milliseconds to block the event loop synchronously once a statement's result is in (timers cannot fire). */
  spinAfter: (sql: string) => number;
  count(fragment: string): number;
  restore(): void;
}

/** Records (and optionally delays) every statement sent through `pool.connect()` clients. */
function spyOn(pool: pg.Pool): PoolSpy {
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  const spy: PoolSpy = {
    log: [],
    errors: [],
    delayBefore: () => 0,
    delayAfter: () => 0,
    beforeSend: () => undefined,
    afterResult: () => undefined,
    spinAfter: () => 0,
    count: (fragment) => spy.log.filter((sql) => sql.includes(fragment)).length,
    restore: () => {
      (pool as { connect: unknown }).connect = connect;
    },
  };
  (pool as { connect: unknown }).connect = async (...args: unknown[]) => {
    // `pool.query` passes a callback; only promise-style transaction clients are spied.
    if (typeof args[0] === "function") return connect(...args);
    const client = (await connect()) as pg.PoolClient;
    const query = client.query.bind(client) as (...queryArgs: unknown[]) => Promise<unknown>;
    const release = client.release.bind(client);
    (client as { query: unknown }).query = async (...queryArgs: unknown[]) => {
      const sql = typeof queryArgs[0] === "string" ? queryArgs[0] : "";
      spy.log.push(sql);
      const before = spy.delayBefore(sql);
      if (before > 0) await sleep(before);
      await spy.beforeSend(sql, queryArgs[1]);
      try {
        const result = await query(...queryArgs);
        const after = spy.delayAfter(sql);
        if (after > 0) await sleep(after);
        await spy.afterResult(sql);
        const spin = spy.spinAfter(sql);
        if (spin > 0) {
          const until = Date.now() + spin;
          while (Date.now() < until) {
            // Busy-wait: the event loop is stalled, so no timer callback can run.
          }
        }
        return result;
      } catch (error) {
        spy.errors.push(String((error as { code?: unknown }).code ?? error));
        throw error;
      }
    };
    (client as { release: unknown }).release = (destroy?: boolean) => {
      (client as { query: unknown }).query = query;
      (client as { release: unknown }).release = release;
      release(destroy);
    };
    return client;
  };
  return spy;
}

const EXPOSURE_INSERT = "insert into convert.experiment_exposures";
const EDGE_READ = "from convert.copurchase_edges";
const PROBE = "snapshot_revision from convert.tenants";

function commerce(
  app: Harness["app"],
  tenantId: string,
  cartToken: string,
  options: { readonly product?: number; readonly orderId?: string } = {},
): Promise<Response> {
  const product = options.product ?? 1;
  const body = JSON.stringify({
    orgId: tenantId,
    clientId: "test",
    slot: SLOT,
    cartToken,
    cartLines: [{ productId: P(product), variantId: V(product), quantity: 1 }],
    currencyCode: "USD",
    subtotal: "50.00",
    ...(options.orderId !== undefined ? { orderId: options.orderId } : {}),
  });
  const timestamp = nowSeconds();
  return Promise.resolve(
    app.request("/v1/checkout-blocks/commerce-render", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-archway-timestamp": timestamp,
        "x-archway-signature": signPayload(PROVIDER_SECRET, body, timestamp),
        "x-archway-client-id": "test",
        "x-archway-org-id": tenantId,
      },
      body,
    }),
  );
}

function offers(app: Harness["app"], tenantId: string, rulesetId: string, product: number) {
  return app.request("/v1/offers", {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-store": tenantId },
    body: JSON.stringify({
      rulesetId,
      context: {
        cart: {
          currencyCode: "USD",
          subtotalCents: 5000,
          lines: [
            {
              lineId: "a",
              productId: P(product),
              variantId: V(product),
              quantity: 1,
              unitPriceCents: 5000,
            },
          ],
        },
      },
    }),
  });
}

describe("PG18 10x render and exposure hot path", () => {
  let h: Harness;
  const snapshotCache = createTenantSnapshotCache<WorkspaceSnapshot>();

  beforeAll(async () => {
    h = await createHarness({
      snapshotCache,
      resolveStorefrontSession: (req: Request) => ({ tenantId: req.headers.get("x-test-store")! }),
    });
  });
  afterAll(async () => h.db.drop());

  async function tenant(label: string): Promise<string> {
    const id = await h.provisionTenant(label, false);
    await applyProfile(h.db.pool, id, hotProfile, { expectedVersion: 0, actor: "test" });
    return id;
  }

  async function exposureCount(tenantId: string): Promise<number> {
    const res = await h.db.pool.query<{ n: number }>(
      "select count(*)::int as n from convert.experiment_exposures where workspace_id = $1",
      [tenantId],
    );
    return res.rows[0]!.n;
  }

  async function impressions(tenantId: string): Promise<number> {
    const res = await h.db.pool.query<{ n: number }>(
      `select coalesce(sum(impressions), 0)::int as n from convert.events_rollup_daily
       where workspace_id = $1 and experiment_key = $2`,
      [tenantId, EXP],
    );
    return res.rows[0]!.n;
  }

  const viewed = (tenantId: string) =>
    h.hostPort.events.filter(
      (e) => e.eventName === "checkout_block_viewed" && e.tenantId === tenantId,
    ).length;

  it("group-commits 50 concurrent unique carts with exact exposures, impressions and events", async () => {
    const id = await tenant("hp-unique");
    const spy = spyOn(h.db.pool);
    try {
      const responses = await Promise.all(
        Array.from({ length: 50 }, (_, i) => commerce(h.app, id, `hp_unique_${i}`)),
      );
      expect(responses.map((r) => r.status)).toEqual(Array(50).fill(200));
      expect(await exposureCount(id)).toBe(50);
      expect(await impressions(id)).toBe(50);
      expect(viewed(id)).toBe(50);
      // Group commit: far fewer exposure statements than renders.
      expect(spy.count(EXPOSURE_INSERT)).toBeGreaterThan(0);
      expect(spy.count(EXPOSURE_INSERT)).toBeLessThan(50);
      expect(spy.errors).toEqual([]);
    } finally {
      spy.restore();
    }
  });

  it("merges 20 concurrent identical-cart renders into exactly one exposure and one view", async () => {
    const id = await tenant("hp-identical");
    expect((await commerce(h.app, id, "hp_warm")).status).toBe(200);
    const spy = spyOn(h.db.pool);
    // Hold another cart's write so all 20 renders of one new cart queue into a single batch.
    let held = false;
    spy.delayBefore = (sql) => (sql.includes(EXPOSURE_INSERT) && !held ? ((held = true), 100) : 0);
    try {
      const blocker = commerce(h.app, id, "hp_blocker");
      await sleep(20);
      const responses = await Promise.all(
        Array.from({ length: 20 }, () => commerce(h.app, id, "hp_same_cart")),
      );
      expect((await blocker).status).toBe(200);
      expect(responses.map((r) => r.status)).toEqual(Array(20).fill(200));
      // One held write, one batch for all 20, and no ERROR 21000 fallback.
      expect(spy.count(EXPOSURE_INSERT)).toBe(2);
      expect(spy.errors).toEqual([]);
      expect(await exposureCount(id)).toBe(3);
      expect(await impressions(id)).toBe(3);
      expect(viewed(id)).toBe(3);
    } finally {
      spy.restore();
    }
  });

  it("skips the write for a committed repeat cart, backfills an order id, and forgets on invalidation", async () => {
    const id = await tenant("hp-dedup");
    const cart = cartIn(id, "treat", "dedup");
    const spy = spyOn(h.db.pool);
    const writes = () => spy.count(EXPOSURE_INSERT);
    try {
      expect((await commerce(h.app, id, cart)).status).toBe(200);
      expect(writes()).toBe(1);
      expect((await commerce(h.app, id, cart)).status).toBe(200);
      expect(writes()).toBe(1);

      const orderId = "gid://shopify/Order/7001";
      expect((await commerce(h.app, id, cart, { orderId })).status).toBe(200);
      expect(writes()).toBe(2);
      const row = await h.db.pool.query<{ order_id: string | null }>(
        "select order_id from convert.experiment_exposures where workspace_id = $1",
        [id],
      );
      expect(row.rows).toEqual([{ order_id: orderId }]);
      expect((await commerce(h.app, id, cart, { orderId })).status).toBe(200);
      expect((await commerce(h.app, id, cart)).status).toBe(200);
      expect(writes()).toBe(2);

      snapshotCache.invalidateTenant(id);
      expect((await commerce(h.app, id, cart)).status).toBe(200);
      expect(writes()).toBe(3);
      expect((await commerce(h.app, id, cart)).status).toBe(200);
      expect(writes()).toBe(3);
      snapshotCache.clear();
      expect((await commerce(h.app, id, cart)).status).toBe(200);
      expect(writes()).toBe(4);
      expect(await exposureCount(id)).toBe(1);
      expect(await impressions(id)).toBe(1);
      expect(viewed(id)).toBe(1);

      const uncached = createApp({
        pool: h.db.pool,
        providerSecret: PROVIDER_SECRET,
        subjectHashKey: SUBJECT_KEY,
        resolveAdminSession: adminSessions,
        hostPort: h.hostPort,
        snapshotCache: false,
        rateLimits: false,
        dedupeReplays: false,
      });
      expect((await commerce(uncached, id, cart)).status).toBe(200);
      expect((await commerce(uncached, id, cart)).status).toBe(200);
      expect(writes()).toBe(6);
    } finally {
      spy.restore();
    }
  });

  it("never commits a timed-out render's exposure and never fails its batched peers", async () => {
    const id = await tenant("hp-latch");
    const short = createApp({
      pool: h.db.pool,
      providerSecret: PROVIDER_SECRET,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      hostPort: h.hostPort,
      snapshotCache,
      rateLimits: false,
      dedupeReplays: false,
      renderTimeoutMs: 350,
    });
    expect((await commerce(h.app, id, "hp_latch_warm")).status).toBe(200);
    const spy = spyOn(h.db.pool);
    // Write 1 (one healthy render) holds 200 ms, so the next renders queue into write 2, which holds 300 ms: the
    // short render's 350 ms deadline passes while write 2 is open, so write 2 rolls back and its survivors retry.
    const holds = [200, 300];
    spy.delayBefore = (sql) => (sql.includes(EXPOSURE_INSERT) ? (holds.shift() ?? 0) : 0);
    try {
      const first = commerce(h.app, id, "hp_latch_0");
      await sleep(30);
      const shortRender = commerce(short, id, "hp_latch_short");
      const peers = [1, 2, 3, 4].map((i) => commerce(h.app, id, `hp_latch_${i}`));
      const [firstRes, shortRes, ...peerRes] = await Promise.all([first, shortRender, ...peers]);
      expect(firstRes!.status).toBe(200);
      expect(shortRes!.status).toBe(204);
      expect(peerRes.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      expect(spy.count(EXPOSURE_INSERT)).toBe(3);
      expect(spy.count("rollback")).toBeGreaterThanOrEqual(1);
    } finally {
      spy.restore();
    }
    expect(await exposureCount(id)).toBe(6);
    expect(await impressions(id)).toBe(6);
    expect(viewed(id)).toBe(6);
    const shortHashes = await h.db.pool.query(
      "select 1 from convert.experiment_exposures where workspace_id = $1 and cart_token_hash is null",
      [id],
    );
    expect(shortHashes.rowCount).toBe(0);
  });

  it("serves every request issued after a direct DB write the new state, even mid-probe", async () => {
    const id = await tenant("hp-linear");
    const cart = cartIn(id, "treat", "linear");
    expect((await commerce(h.app, id, cart)).status).toBe(200);
    const spy = spyOn(h.db.pool);
    // A probe that already read the tenant row answers late, as if the network were slow.
    spy.delayAfter = (sql) => (sql.includes(PROBE) ? 40 : 0);
    const direct = (sql: string) =>
      withTenantTransaction(h.db.pool, id, async (client) => {
        await client.query(sql, [id]);
      });
    try {
      for (let round = 0; round < 3; round++) {
        const inFlight = Array.from({ length: 5 }, () => commerce(h.app, id, cart));
        await sleep(10);
        await direct("update convert.tenants set status = 'paused' where workspace_id = $1");
        const after = await Promise.all(Array.from({ length: 5 }, () => commerce(h.app, id, cart)));
        expect(after.map((r) => r.status)).toEqual([204, 204, 204, 204, 204]);
        await Promise.all(inFlight);
        await direct("update convert.tenants set status = 'active' where workspace_id = $1");
        const resumed = await Promise.all(
          Array.from({ length: 5 }, () => commerce(h.app, id, cart)),
        );
        expect(resumed.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      }

      const inFlight = Array.from({ length: 5 }, () => commerce(h.app, id, cart));
      await sleep(10);
      await direct(
        `update convert.blocks set config_json = jsonb_set(config_json, '{heading}', '"Fresh picks"')
         where workspace_id = $1 and key = 'offer'`,
      );
      const after = await Promise.all(Array.from({ length: 5 }, () => commerce(h.app, id, cart)));
      for (const res of after) expect(await res.text()).toContain("Fresh picks");
      await Promise.all(inFlight);

      // Co-purchase edges: an edge committed while a read is in flight shows on every later request.
      const edgeCart = cartIn(id, "treat", "edge");
      expect((await commerce(h.app, id, edgeCart, { product: 3 })).status).toBe(204);
      spy.delayAfter = (sql) => (sql.includes(EDGE_READ) ? 40 : 0);
      const edgeInFlight = Array.from({ length: 5 }, () =>
        commerce(h.app, id, edgeCart, { product: 3 }),
      );
      await sleep(10);
      await withTenantTransaction(h.db.pool, id, async (client) => {
        await client.query(
          `insert into convert.copurchase_edges
            (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence)
           values ($1, $2, $3, $4, 10, 0.2, 0.5)`,
          [id, P(3), P(5), V(5)],
        );
      });
      const withEdge = await Promise.all(
        Array.from({ length: 5 }, () => commerce(h.app, id, edgeCart, { product: 3 })),
      );
      for (const res of withEdge) expect(await res.text()).toContain(V(5));
      await Promise.all(edgeInFlight);
    } finally {
      spy.restore();
    }
  });

  it("reads co-purchase edges only when a fallback-only ruleset's primary rules come up empty", async () => {
    const id = await tenant("hp-lazy");
    const treat = cartIn(id, "treat", "lazy");
    const spy = spyOn(h.db.pool);
    const edgeReads = () => spy.count(EDGE_READ);
    try {
      expect(await (await offers(h.app, id, "picks", 1)).json()).toMatchObject({
        candidates: [{ variantId: V(4) }],
      });
      const primary = await commerce(h.app, id, treat);
      expect(primary.status).toBe(200);
      expect(await primary.text()).toContain(V(4));
      // A ruleset with no co-purchase action never reads edges.
      expect(await (await offers(h.app, id, "plain", 3)).json()).toMatchObject({
        candidates: [],
      });
      expect(edgeReads()).toBe(0);

      expect(await (await offers(h.app, id, "picks", 3)).json()).toMatchObject({ candidates: [] });
      expect(edgeReads()).toBe(1);
      await withTenantTransaction(h.db.pool, id, async (client) => {
        await client.query(
          `insert into convert.copurchase_edges
            (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence)
           values ($1, $2, $3, $4, 10, 0.2, 0.5)`,
          [id, P(3), P(5), V(5)],
        );
      });
      expect(await (await offers(h.app, id, "picks", 3)).json()).toMatchObject({
        candidates: [{ variantId: V(5), actionType: "copurchase" }],
      });
      expect(edgeReads()).toBe(2);
      const fallback = await commerce(h.app, id, treat, { product: 3 });
      expect(fallback.status).toBe(200);
      expect(await fallback.text()).toContain(V(5));
      expect(edgeReads()).toBe(3);
    } finally {
      spy.restore();
    }
  });

  it("reads co-purchase edges only when a primary co-purchase rule matches a shown block's cart", async () => {
    const id = await h.provisionTenant("hp-primary", false);
    await applyProfile(h.db.pool, id, primaryCopurchaseProfile, {
      expectedVersion: 0,
      actor: "test",
    });
    await withTenantTransaction(h.db.pool, id, async (client) => {
      await client.query(
        `insert into convert.copurchase_edges
          (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence)
         values ($1, $2, $3, $4, 10, 0.2, 0.5)`,
        [id, P(2), P(5), V(5)],
      );
    });
    const treat = cartIn(id, "treat", "primary");
    const holdout = cartIn(id, "control", "primary");
    const spy = spyOn(h.db.pool);
    const edgeReads = () => spy.count(EDGE_READ);
    try {
      // The rule's cart condition does not match: no edges are read on either route.
      expect(await (await offers(h.app, id, "primary", 3)).json()).toMatchObject({
        candidates: [],
        matchedRuleIds: [],
      });
      const unmatched = await commerce(h.app, id, treat, { product: 3 });
      expect(await unmatched.text()).not.toContain(V(5));
      expect(edgeReads()).toBe(0);

      // A holdout shopper never sees the upsell block, so a matching cart still reads no edges.
      const held = await commerce(h.app, id, holdout, { product: 2 });
      expect(held.status).toBeLessThan(300);
      expect(await held.text()).not.toContain(V(5));
      expect(edgeReads()).toBe(0);

      // A matching cart reads edges once per request and returns the co-purchase candidate.
      expect(await (await offers(h.app, id, "primary", 2)).json()).toMatchObject({
        candidates: [{ variantId: V(5), actionType: "copurchase" }],
        matchedRuleIds: ["r_personalized_copurchase"],
      });
      expect(edgeReads()).toBe(1);
      const matched = await commerce(h.app, id, treat, { product: 2 });
      expect(matched.status).toBe(200);
      expect(await matched.text()).toContain(V(5));
      expect(edgeReads()).toBe(2);
    } finally {
      spy.restore();
    }
  });

  // ---- Review R2 regressions ----

  const setStatus = (tenantId: string, status: "active" | "paused") =>
    h.db.pool.query("update convert.tenants set status = $2 where workspace_id = $1", [
      tenantId,
      status,
    ]);
  const IN_RR_TX = "isolation level repeatable read";
  const MISS_LOAD = "snapshot_revision from convert.tenants where workspace_id = $1";
  /** A config change and an edge insert committed together, by another connection. */
  const changeConfigAndAddEdge = (tenantId: string) =>
    withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `update convert.rulesets set definition_json = jsonb_set(definition_json, '{fallbackAction}',
           jsonb_build_object('type', 'static_variants', 'variantIds', jsonb_build_array($2::text)))
         where workspace_id = $1 and key = 'picks'`,
        [tenantId, V(6)],
      );
      await client.query(
        `update convert.blocks set config_json = jsonb_set(config_json, '{heading}', '"Fresh picks"')
         where workspace_id = $1 and key = 'offer'`,
        [tenantId],
      );
      await client.query(
        `insert into convert.copurchase_edges
          (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence)
         values ($1, $2, $3, $4, 10, 0.2, 0.5)`,
        [tenantId, P(3), P(5), V(5)],
      );
    });

  it("[P1] never evaluates a pre-change ruleset against edges committed with a config change (offers)", async () => {
    const id = await tenant("hp-r2-offers");
    // Warm the snapshot cache at the old revision.
    expect(await (await offers(h.app, id, "picks", 3)).json()).toMatchObject({ candidates: [] });
    const spy = spyOn(h.db.pool);
    let fired = false;
    // Between the workspace probe and the edge read: the fallback becomes static V(6) and a P(3) -> V(5) edge lands.
    spy.beforeSend = async (sql) => {
      if (fired || !sql.includes(EDGE_READ)) return;
      fired = true;
      await changeConfigAndAddEdge(id);
    };
    try {
      const body = await (await offers(h.app, id, "picks", 3)).json();
      // Old ruleset + new edge (V(5) via the old co-purchase fallback) never existed in any snapshot.
      expect(JSON.stringify(body)).not.toContain(V(5));
      expect(body).toMatchObject({
        candidates: [{ variantId: V(6), actionType: "static_variants" }],
      });
      expect(fired).toBe(true);
      expect(spy.errors).toEqual([]);
    } finally {
      spy.restore();
    }
  });

  it("[P1] never renders pre-change blocks with edges committed with a config change (checkout)", async () => {
    const id = await tenant("hp-r2-render");
    const treat = cartIn(id, "treat", "r2render");
    expect((await commerce(h.app, id, treat, { product: 3 })).status).toBe(204);
    const spy = spyOn(h.db.pool);
    let fired = false;
    spy.beforeSend = async (sql) => {
      if (fired || !sql.includes(EDGE_READ)) return;
      fired = true;
      await changeConfigAndAddEdge(id);
    };
    try {
      const res = await commerce(h.app, id, treat, { product: 3 });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(V(5));
      expect(text).toContain(V(6));
      expect(text).toContain("Fresh picks");
      expect(fired).toBe(true);
    } finally {
      spy.restore();
    }
  });

  it("[P1] fails closed when the tenant is paused between the workspace probe and the edge read", async () => {
    const id = await tenant("hp-r2-pause");
    const treat = cartIn(id, "treat", "r2pause");
    expect((await commerce(h.app, id, treat, { product: 3 })).status).toBe(204);
    await withTenantTransaction(h.db.pool, id, async (client) => {
      await client.query(
        `insert into convert.copurchase_edges
          (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence)
         values ($1, $2, $3, $4, 10, 0.2, 0.5)`,
        [id, P(3), P(5), V(5)],
      );
    });
    const spy = spyOn(h.db.pool);
    spy.beforeSend = async (sql) => {
      if (sql.includes(EDGE_READ)) await setStatus(id, "paused");
    };
    try {
      expect((await offers(h.app, id, "picks", 3)).status).toBe(404);
      await setStatus(id, "active");
      expect((await commerce(h.app, id, treat, { product: 3 })).status).toBe(204);
    } finally {
      spy.restore();
      await setStatus(id, "active");
    }
    expect(await (await offers(h.app, id, "picks", 3)).json()).toMatchObject({
      candidates: [{ variantId: V(5) }],
    });
  });

  it("[P1] never shows a pre-change survey against answers committed with a config change", async () => {
    const pilot = JSON.parse(
      readFileSync(
        new URL("../../../examples/merchant-pilot.convert-profile.json", import.meta.url),
        "utf8",
      ),
    ) as { surveys: unknown[]; blocks: Array<{ blockType: string }> };
    const id = await h.provisionTenant("hp-r2-survey", false);
    await applyProfile(
      h.db.pool,
      id,
      {
        ...hotProfile,
        surveys: pilot.surveys,
        blocks: [...hotProfile.blocks, pilot.blocks.find((b) => b.blockType === "survey_card")!],
      },
      { expectedVersion: 0, actor: "test" },
    );
    const SURVEY = "srv_post_purchase_attribution";
    const orderId = "gid://shopify/Order/8801";
    await withTenantTransaction(h.db.pool, id, async (client) => {
      await client.query(
        `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key)
         values ($1, $2, $3, 'instagram')`,
        [id, SURVEY, orderId],
      );
    });
    const render = () => {
      const body = JSON.stringify({
        orgId: id,
        clientId: "test",
        slot: SLOT,
        cartToken: "hp_r2_survey",
        cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
        currencyCode: "USD",
        subtotal: "50.00",
        orderId,
        acceptedTypes: ["survey_card"],
      });
      const timestamp = nowSeconds();
      return h.app.request(
        "/v1/checkout-blocks/commerce-render/blocks/blk_thank_you_attribution_survey",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-archway-timestamp": timestamp,
            "x-archway-signature": signPayload(PROVIDER_SECRET, body, timestamp),
            "x-archway-client-id": "test",
            "x-archway-org-id": id,
          },
          body,
        },
      );
    };
    // Answered: nothing to show, and the workspace is now cached at the old revision.
    expect((await render()).status).toBe(204);
    const spy = spyOn(h.db.pool);
    let fired = false;
    // Between the workspace probe and the answers read: the answer is withdrawn and the prompt rewritten together.
    spy.beforeSend = async (sql) => {
      if (fired || !sql.includes("convert.survey_responses") || !/^\s*select/.test(sql)) return;
      fired = true;
      await withTenantTransaction(h.db.pool, id, async (client) => {
        await client.query("delete from convert.survey_responses where workspace_id = $1", [id]);
        await client.query(
          "update convert.survey_questions set prompt = 'Fresh prompt?' where workspace_id = $1",
          [id],
        );
      });
    };
    try {
      const res = await render();
      // The old prompt with no answer never existed: only the new prompt (or the old answered state) is allowed.
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Fresh prompt?");
      expect(fired).toBe(true);
    } finally {
      spy.restore();
    }
  });

  it("[P1] never hands a resumed tenant an earlier caller's paused-state load, and counts no hit for it", async () => {
    const id = await tenant("hp-r2-resume");
    const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
    const spy = spyOn(h.db.pool);
    let paused = false;
    let resumed = false;
    let second: Promise<WorkspaceSnapshot | null> | undefined;
    // Caller 1's probe saw the tenant active; it is paused before caller 1's miss transaction takes its snapshot.
    spy.beforeSend = async (sql) => {
      if (paused || !sql.includes(IN_RR_TX)) return;
      paused = true;
      await setStatus(id, "paused");
    };
    // Caller 1's miss read saw it paused. Before caller 1 rolls back, the tenant resumes (same revision key), and
    // caller 2 probes it active and attaches to caller 1's still-running load.
    spy.afterResult = async (sql) => {
      if (resumed || !sql.includes(MISS_LOAD)) return;
      resumed = true;
      await setStatus(id, "active");
      const probes = spy.count(PROBE);
      second = loadActiveWorkspace(h.db.pool, id, cache);
      for (let i = 0; i < 100 && spy.count(PROBE) === probes; i++) await sleep(2);
      await sleep(30);
    };
    try {
      const first = await loadActiveWorkspace(h.db.pool, id, cache);
      expect(paused && resumed).toBe(true);
      expect(first).toBeNull();
      const resumedResult = await second!;
      expect(resumedResult).not.toBeNull();
      expect(resumedResult!.experimentsByKey[EXP]).toBeDefined();
      // Neither the failed shared load nor the retry is a hit.
      expect(cache.stats().hits).toBe(0);
      expect(cache.stats().misses).toBeGreaterThanOrEqual(2);
    } finally {
      spy.restore();
      await setStatus(id, "active");
    }
  });

  // ---- Review R3 regressions ----

  /** The workspace miss load: the only statement that reads `convert.blocks`. */
  const WORKSPACE_LOAD = "from convert.blocks where workspace_id=$1 and enabled";
  const TENANT_READ = "snapshot_revision from convert.tenants";

  /** Holds `convert.blocks` exclusively from a connection the pool spy never sees, until `release()`. */
  async function blockWorkspaceLoads(): Promise<{ release(): Promise<void> }> {
    const locker = await h.db.pool.connect();
    await locker.query("begin; lock table convert.blocks in access exclusive mode");
    let released = false;
    return {
      async release() {
        if (released) return;
        released = true;
        await locker.query("commit");
        locker.release();
      },
    };
  }

  /**
   * Runs a 30 ms caller into a workspace miss that cannot finish in 30 ms and, just before its load statement is sent,
   * a 700 ms caller that joins that load. Returns both outcomes and the number of miss loads sent.
   */
  async function shortThenLongMiss<T>(
    run: (statementTimeoutMs: number) => Promise<T>,
    longMs = 700,
  ): Promise<{ short: PromiseSettledResult<T>; long: PromiseSettledResult<T>; loads: number }> {
    const lock = await blockWorkspaceLoads();
    const spy = spyOn(h.db.pool);
    let long: Promise<T> | undefined;
    spy.beforeSend = async (sql) => {
      if (long || !sql.includes(WORKSPACE_LOAD)) return;
      const reads = spy.count(TENANT_READ);
      long = run(longMs);
      // A short-budget joiner may reject before this helper awaits it.
      long.catch(() => undefined);
      // The long caller has read the tenant revision; a moment later it is attached to the short caller's load.
      for (let i = 0; i < 100 && spy.count(TENANT_READ) === reads; i++) await sleep(2);
      await sleep(20);
    };
    try {
      const [short] = await Promise.allSettled([run(30)]);
      await lock.release();
      const [settledLong] = await Promise.allSettled([long!]);
      return { short: short!, long: settledLong!, loads: spy.count(WORKSPACE_LOAD) };
    } finally {
      spy.restore();
      await lock.release();
    }
  }

  it("[P2] a 700 ms caller joined to a 30 ms caller's timed-out miss load retries on its own budget", async () => {
    const id = await tenant("hp-r3-budget");
    const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
    const { short, long, loads } = await shortThenLongMiss((statementTimeoutMs) =>
      loadActiveWorkspace(h.db.pool, id, cache, undefined, { statementTimeoutMs }),
    );
    expect(short).toMatchObject({ status: "rejected", reason: { code: "57014" } });
    expect(long.status).toBe("fulfilled");
    expect(
      (long as PromiseFulfilledResult<WorkspaceSnapshot | null>).value?.experimentsByKey[EXP],
    ).toBeDefined();
    // The shared load that timed out, then the long caller's own.
    expect(loads).toBe(2);
  });

  it("[P2] activeWorkspace reloads on its own transaction when the load it joined timed out", async () => {
    const id = await tenant("hp-r3-budget-tx");
    const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
    const { short, long, loads } = await shortThenLongMiss((statementTimeoutMs) =>
      withTenantTransaction(h.db.pool, id, (client) => activeWorkspace(client, id, cache), {
        readOnly: true,
        isolationLevel: "repeatable read",
        statementTimeoutMs,
      }),
    );
    expect(short).toMatchObject({ status: "rejected", reason: { code: "57014" } });
    expect(long.status).toBe("fulfilled");
    expect(
      (long as PromiseFulfilledResult<WorkspaceSnapshot | null>).value?.experimentsByKey[EXP],
    ).toBeDefined();
    expect(loads).toBe(2);
  });

  // ---- Review R4 regressions ----

  it("[P2] a 700 ms caller whose joined miss timed out never joins a second 30 ms caller's miss", async () => {
    const id = await tenant("hp-r4-direct");
    const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
    const events: { cache: string; hit: boolean }[] = [];
    const telemetry = {
      recordCacheEvent: (event: { cache: string; hit: boolean }) => events.push(event),
    };
    const caller = new AsyncLocalStorage<string>();
    const run = (name: string, statementTimeoutMs: number) =>
      caller.run(name, () =>
        loadActiveWorkspace(h.db.pool, id, cache, telemetry as never, { statementTimeoutMs }),
      );
    const lock = await blockWorkspaceLoads();
    const spy = spyOn(h.db.pool);
    let long: Promise<WorkspaceSnapshot | null> | undefined;
    let second: Promise<WorkspaceSnapshot | null> | undefined;
    let longJoined = false;
    let secondLoadSent = false;
    spy.beforeSend = async (sql) => {
      const who = caller.getStore();
      if (who === "first" && sql.includes(WORKSPACE_LOAD) && !long) {
        const reads = spy.count(TENANT_READ);
        long = run("long", 700);
        for (let i = 0; i < 100 && spy.count(TENANT_READ) === reads; i++) await sleep(2);
        await sleep(20);
        longJoined = true;
      } else if (who === "second" && sql.includes(WORKSPACE_LOAD)) {
        secondLoadSent = true;
      } else if (who === "long" && longJoined && !second) {
        // The long caller's first statement after its joined load timed out: hold it until a second 30 ms caller's
        // miss load is in flight, which a retry through the cache would join.
        second = run("second", 30);
        second.catch(() => undefined);
        await waitFor(() => secondLoadSent);
      }
    };
    try {
      const [first] = await Promise.allSettled([run("first", 30)]);
      expect(first).toMatchObject({ status: "rejected", reason: { code: "57014" } });
      await waitFor(() => second !== undefined);
      const [secondResult] = await Promise.allSettled([second!]);
      expect(secondResult).toMatchObject({ status: "rejected", reason: { code: "57014" } });
      await lock.release();
      const workspace = await long!;
      expect(workspace?.experimentsByKey[EXP]).toBeDefined();
      // Both short callers' shared loads, then the long caller's own direct load.
      expect(spy.count(WORKSPACE_LOAD)).toBe(3);
      expect(events).toContainEqual({ cache: "workspace_snapshot", hit: false });
      expect(events).not.toContainEqual({ cache: "workspace_snapshot", hit: true });
    } finally {
      spy.restore();
      await lock.release();
    }
  });

  const readStatementTimeout =
    (id: string, cache: ReturnType<typeof createTenantSnapshotCache<WorkspaceSnapshot>>) =>
    (statementTimeoutMs: number) =>
      readConsistently(h.db.pool, id, cache, undefined, statementTimeoutMs, async (client) => {
        const {
          rows: [row],
        } = await client.query<{ ms: string }>(
          "select (extract(epoch from current_setting('statement_timeout')::interval) * 1000)::int::text as ms",
        );
        return Number(row!.ms);
      });

  it("[P2] a 10 ms readConsistently caller joined to a 30 ms timed-out miss fails without another load", async () => {
    const id = await tenant("hp-r4-rc-short");
    const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
    const { short, long, loads } = await shortThenLongMiss(readStatementTimeout(id, cache), 10);
    expect(short).toMatchObject({ status: "rejected", reason: { code: "57014" } });
    expect(long).toMatchObject({ status: "rejected", reason: { code: "57014" } });
    // Only the shared load that timed out: the 10 ms caller's budget was spent before it could load on its own.
    expect(loads).toBe(1);
  });

  it("[P2] a 500 ms readConsistently caller joined to a 30 ms timed-out miss reloads on its remaining budget", async () => {
    const id = await tenant("hp-r4-rc-long");
    const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
    const { short, long, loads } = await shortThenLongMiss(readStatementTimeout(id, cache), 500);
    expect(short).toMatchObject({ status: "rejected", reason: { code: "57014" } });
    expect(long.status).toBe("fulfilled");
    const result = (
      long as PromiseFulfilledResult<{ workspace: WorkspaceSnapshot; data: number } | null>
    ).value;
    expect(result?.workspace.experimentsByKey[EXP]).toBeDefined();
    // The fallback load and every later statement run on what is left of the 500 ms budget, not a fresh 500 ms.
    expect(result!.data).toBeGreaterThan(0);
    expect(result!.data).toBeLessThan(500);
    expect(loads).toBe(2);
  });

  it("[P1] reads a survey's answers and co-purchase edges from one snapshot when both change in between", async () => {
    const pilot = JSON.parse(
      readFileSync(
        new URL("../../../examples/merchant-pilot.convert-profile.json", import.meta.url),
        "utf8",
      ),
    ) as { surveys: unknown[]; blocks: Array<{ blockType: string }> };
    const id = await h.provisionTenant("hp-r3-survey-edges", false);
    await applyProfile(
      h.db.pool,
      id,
      {
        ...hotProfile,
        surveys: pilot.surveys,
        blocks: [...hotProfile.blocks, pilot.blocks.find((b) => b.blockType === "survey_card")!],
      },
      { expectedVersion: 0, actor: "test" },
    );
    const SURVEY = "srv_post_purchase_attribution";
    const orderId = "gid://shopify/Order/8802";
    const treat = cartIn(id, "treat", "r3survey");
    // P(3) misses the static rule, so the treatment's offer block falls back to co-purchase and needs edges.
    const render = async () => {
      const res = await h.signedPost("/v1/checkout-blocks/render", {
        tenantId: id,
        slot: SLOT,
        cartToken: treat,
        cartLines: [
          { lineId: "a", productId: P(3), variantId: V(3), quantity: 1, unitPriceCents: 5000 },
        ],
        subtotalCents: 5000,
        countryCode: "US",
        currencyCode: "USD",
        orderId,
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      return { survey: text.includes(SURVEY), edge: text.includes(V(5)) };
    };
    // Unanswered, no edges: the survey alone, and the workspace is now cached at this revision.
    expect(await render()).toEqual({ survey: true, edge: false });

    const spy = spyOn(h.db.pool);
    let fired = false;
    // After the render read the (unanswered) survey and before it reads edges, the buyer submits the survey and a
    // P(3) -> V(5) edge lands, neither bumping the snapshot revision.
    spy.beforeSend = async (sql) => {
      if (fired || !sql.includes(EDGE_READ)) return;
      fired = true;
      await withTenantTransaction(h.db.pool, id, async (client) => {
        await client.query(
          `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key)
           values ($1, $2, $3, 'instagram')`,
          [id, SURVEY, orderId],
        );
        await client.query(
          `insert into convert.copurchase_edges
            (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence)
           values ($1, $2, $3, $4, 10, 0.2, 0.5)`,
          [id, P(3), P(5), V(5)],
        );
      });
    };
    try {
      const shown = await render();
      expect(fired).toBe(true);
      // Before the commit (unanswered survey, no edge) or after it (answered, edge): never the unanswered survey next
      // to the edge committed with its answer.
      expect([
        { survey: true, edge: false },
        { survey: false, edge: true },
      ]).toContainEqual(shown);
      expect(spy.errors).toEqual([]);
    } finally {
      spy.restore();
    }
    expect(await render()).toEqual({ survey: false, edge: true });
  });

  it("[P1] forgets exposure dedup on shop/redact and never matches a recreated experiment", async () => {
    const id = await tenant("hp-r2-redact");
    const cart = cartIn(id, "treat", "redact");
    const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
    const appFor = (processCache: typeof cache) =>
      createApp({
        pool: h.db.pool,
        providerSecret: PROVIDER_SECRET,
        subjectHashKey: SUBJECT_KEY,
        resolveAdminSession: adminSessions,
        hostPort: h.hostPort,
        snapshotCache: processCache,
        rateLimits: false,
        dedupeReplays: false,
        webhooks: {
          shopifyReceiver: {
            // A verified shop/redact that deletes the tenant's exposures, as the privacy handler does.
            receive: async () => {
              await withTenantTransaction(h.db.pool, id, async (client) => {
                await client.query(
                  "delete from convert.experiment_exposures where workspace_id = $1",
                  [id],
                );
              });
              return { status: 200, outcome: "processed" };
            },
          },
        },
      });
    const app = appFor(cache);
    const spy = spyOn(h.db.pool);
    const writes = () => spy.count(EXPOSURE_INSERT);
    try {
      expect((await commerce(app, id, cart)).status).toBe(200);
      expect((await commerce(app, id, cart)).status).toBe(200);
      expect(writes()).toBe(1);

      const redact = await app.request("/v1/webhooks/shopify", {
        method: "POST",
        body: "{}",
        headers: { "x-shopify-topic": "shop/redact" },
      });
      expect(redact.status).toBe(200);
      expect(await exposureCount(id)).toBe(0);
      expect(cache.stats().size).toBe(0);
      expect((await commerce(app, id, cart)).status).toBe(200);
      expect(writes()).toBe(2);
      expect(await exposureCount(id)).toBe(1);

      // Another process that never saw a webhook: its dedup entry is for the old revision and experiment row.
      const other = createTenantSnapshotCache<WorkspaceSnapshot>();
      const otherApp = appFor(other);
      expect((await commerce(otherApp, id, cart)).status).toBe(200);
      expect(writes()).toBe(3);
      expect((await commerce(otherApp, id, cart)).status).toBe(200);
      expect(writes()).toBe(3);
      // Redact and reinstall elsewhere: exposures gone, the experiment recreated with a new id and revision.
      await withTenantTransaction(h.db.pool, id, async (client) => {
        await client.query("delete from convert.experiment_exposures where workspace_id = $1", [
          id,
        ]);
        await client.query(
          "update convert.experiments set experiment_id = uuidv7() where workspace_id = $1 and key = $2",
          [id, EXP],
        );
      });
      expect((await commerce(otherApp, id, cart)).status).toBe(200);
      expect(writes()).toBe(4);
      expect(await exposureCount(id)).toBe(1);
    } finally {
      spy.restore();
    }
  });

  it("[P2] aborts and never commits a render whose deadline passed before its timer could fire", async () => {
    const id = await tenant("hp-r2-gate");
    const short = createApp({
      pool: h.db.pool,
      providerSecret: PROVIDER_SECRET,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      hostPort: h.hostPort,
      snapshotCache,
      rateLimits: false,
      dedupeReplays: false,
      renderTimeoutMs: 250,
    });
    expect((await commerce(h.app, id, "hp_gate_warm")).status).toBe(200);
    const shortCart = "hp_gate_short";
    const spy = spyOn(h.db.pool);
    // Write 1 (one healthy render) holds 100 ms so the short render and a healthy peer share write 2. Write 2's result
    // then stalls the event loop past the short render's deadline: its timer cannot fire before the commit gate runs.
    const holds = [100];
    let spun = false;
    spy.delayBefore = (sql) => (sql.includes(EXPOSURE_INSERT) ? (holds.shift() ?? 0) : 0);
    spy.spinAfter = (sql) => {
      if (!sql.includes(EXPOSURE_INSERT) || holds.length > 0 || spun) return 0;
      if (spy.count(EXPOSURE_INSERT) < 2) return 0;
      spun = true;
      return 300;
    };
    try {
      const first = commerce(h.app, id, "hp_gate_0");
      await sleep(20);
      const shortRender = commerce(short, id, shortCart);
      const peer = commerce(h.app, id, "hp_gate_peer");
      const [firstRes, shortRes, peerRes] = await Promise.all([first, shortRender, peer]);
      expect(spun).toBe(true);
      expect(firstRes.status).toBe(200);
      expect(shortRes.status).toBe(204);
      expect(peerRes.status).toBe(200);
      expect(spy.count("rollback")).toBeGreaterThanOrEqual(1);
    } finally {
      spy.restore();
    }
    const hashes = await h.db.pool.query<{ n: number }>(
      "select count(*)::int as n from convert.experiment_exposures where workspace_id = $1 and cart_token_hash = $2",
      [id, hashCartToken(SUBJECT_KEY, id, shortCart)],
    );
    expect(hashes.rows[0]!.n).toBe(0);
    expect(await exposureCount(id)).toBe(3);
    expect(await impressions(id)).toBe(3);
  });
});

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

const ruleset = (cartInventory: boolean): Ruleset =>
  ({
    id: "needs",
    rules: [
      {
        id: "late",
        priority: 20,
        conditions: [{ type: "inventory_level", variantIds: [V(9)], min: 1 }],
        action: { type: "collection_filter", collectionId: "late", limit: 2 },
      },
      {
        id: "early",
        priority: 10,
        conditions: [
          {
            type: "group",
            match: "any",
            conditions: [
              cartInventory
                ? { type: "inventory_level", min: 1 }
                : { type: "inventory_level", variantIds: [V(8), V(9)], min: 1 },
            ],
          },
        ],
        action: { type: "collection_filter", collectionId: "early" },
      },
    ],
    fallbackAction: { type: "static_variants", variantIds: [V(5)] },
  }) as unknown as Ruleset;

describe("catalogNeeds memoization", () => {
  const lines: CartLine[] = [
    { lineId: "a", productId: P(1), variantId: V(1), quantity: 1, unitPriceCents: 100 },
    { lineId: "b", productId: P(2), variantId: V(2), quantity: 1, unitPriceCents: 100 },
  ];
  const otherLines: CartLine[] = [
    { lineId: "c", productId: P(3), variantId: V(3), quantity: 1, unitPriceCents: 100 },
  ];
  it("returns exactly what an unfrozen ruleset computes, per cart, in rule-priority order", () => {
    for (const cartInventory of [false, true]) {
      const frozen = deepFreeze(ruleset(cartInventory));
      for (const cart of [lines, otherLines, lines]) {
        expect(catalogNeeds(frozen, cart)).toEqual(catalogNeeds(ruleset(cartInventory), cart));
      }
    }
    const cartBound = deepFreeze(ruleset(true));
    expect(catalogNeeds(cartBound, lines).inventoryVariantIds).toEqual([V(1), V(2), V(9)]);
    expect(catalogNeeds(cartBound, otherLines).inventoryVariantIds).toEqual([V(3), V(9)]);
    const fixed = deepFreeze(ruleset(false));
    expect(catalogNeeds(fixed, lines)).toEqual({
      inventoryVariantIds: [V(8), V(9)],
      referencedVariantIds: [],
      collectionIds: ["early", "late"],
      productIds: [],
      actionNeeds: [
        { kind: "collection", id: "early" },
        { kind: "collection", id: "late", limit: 2 },
      ],
    });
  });
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const timeout = () =>
  Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });

describe("budget-aware linearizable coalescer", () => {
  it("[P2] runs a queued load with its longest waiter's budget, so a 55 ms caller never fails a 700 ms peer", async () => {
    let now = 0;
    const coalescer = createLinearizableCoalescer<string, string>({ nowMs: () => now });
    const budgets: Array<number | undefined> = [];
    const active = deferred<string>();
    const first = coalescer.run("k", (budget) => (budgets.push(budget), active.promise), 700);
    now = 10;
    // Both queue behind the active load; the short caller arrives first and must not set the shared timeout.
    const short = coalescer.run("k", async (budget) => (budgets.push(budget), "fresh"), 55);
    const long = coalescer.run("k", async (budget) => (budgets.push(budget), "fresh"), 700);
    now = 20;
    active.resolve("old");
    expect(await first).toBe("old");
    expect(await short).toBe("fresh");
    expect(await long).toBe("fresh");
    // One shared queued load, with the 700 ms caller's deadline (710) less the 20 ms already spent.
    expect(budgets).toEqual([700, 690]);
  });

  it("[P2] retries a caller alone when its shared load timed out on a shorter budget than it still has", async () => {
    // Readings of a wall clock (Date.now is not monotonic) that steps back while the queued load launches, so that
    // load runs with 300 ms although its caller still has 700 ms.
    const readings = [0, 400, 0];
    const coalescer = createLinearizableCoalescer<string, string>({
      nowMs: () => readings.shift() ?? 0,
    });
    const budgets: Array<number | undefined> = [];
    const active = deferred<string>();
    void coalescer.run("k", () => active.promise, 100);
    const queued = coalescer.run(
      "k",
      async (budget) => {
        budgets.push(budget);
        if (budgets.length === 1) throw timeout();
        return "retried";
      },
      700,
    );
    active.resolve("x");
    expect(await queued).toBe("retried");
    expect(budgets).toEqual([300, 700]);
  });

  it("[P2] does not retry a timeout the caller's own budget could not have outlived", async () => {
    const coalescer = createLinearizableCoalescer<string, string>({ nowMs: () => 0 });
    const active = deferred<string>();
    void coalescer.run("k", () => active.promise, 100);
    let calls = 0;
    const queued = coalescer.run(
      "k",
      async () => {
        calls += 1;
        throw timeout();
      },
      700,
    );
    active.resolve("x");
    await expect(queued).rejects.toMatchObject({ code: "57014" });
    expect(calls).toBe(1);
  });
});

describe("exposure dedup cache keys", () => {
  const key = {
    tenantId: "t",
    revision: "100",
    experimentId: "e1",
    experimentKey: "exp",
    exposureHash: "h",
  };

  it("[P1] never matches across a revision, a recreated experiment row, or past its TTL", () => {
    let now = 0;
    const cache = new ExposureDedupCache(10, { ttlMs: 60_000, nowMs: () => now });
    cache.remember(key, true);
    expect(cache.get(key)).toMatchObject({ hasOrderId: true });
    expect(cache.get({ ...key, revision: "101" })).toBeUndefined();
    expect(cache.get({ ...key, experimentId: "e2" })).toBeUndefined();
    expect(cache.get({ ...key, experimentId: null })).toBeUndefined();
    now = 59_999;
    expect(cache.get(key)).toBeDefined();
    now = 60_000;
    expect(cache.get(key)).toBeUndefined();
    cache.remember(key, false);
    // An expired entry's order id is not inherited.
    expect(cache.get(key)).toMatchObject({ hasOrderId: false });
  });
});
