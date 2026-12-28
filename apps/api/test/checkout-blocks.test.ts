import { createHmac } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { assignExperimentBucket, computeExposureHash } from "@archwayai/convert-rules-engine";
import { parseCheckoutBlock } from "../../../extensions/shopify-checkout-ui/src/controller.ts";
import {
  CheckoutBlocksResponseSchema,
  UpsellOfferSchema,
  type CheckoutBlock,
  type CheckoutBlocksResponse,
} from "../src/contract.ts";
import { RenderDeadlineError, RenderLatch } from "../src/routes/checkout-blocks.ts";
import {
  createHarness,
  nowSeconds,
  P,
  PROVIDER_SECRET,
  readSigned,
  SUBJECT_KEY,
  V,
  type Harness,
} from "./support/harness.ts";
import { Secret } from "@archwayai/convert-host";

const EXPERIMENT = "exp_thank_you_monetize_v1";
const THANK_YOU = "thank_you_after_details";
const CHECKOUT = "after_order_summary";

interface Line {
  lineId: string;
  productId: string;
  variantId: string;
  quantity: number;
  unitPriceCents: number;
  tags?: string[];
  attributes?: Array<{ key: string; value: string }>;
}

const personalizedLine = (n: number): Line => ({
  lineId: `line-${n}`,
  productId: P(n),
  variantId: V(n),
  quantity: 1,
  unitPriceCents: 3000,
  attributes: [{ key: "Character", value: "Hero" }],
});

function renderBody(
  tenantId: string,
  slot: string,
  cartToken: string,
  lines: Line[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    tenantId,
    slot,
    cartToken,
    cartLines: lines,
    subtotalCents: lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0),
    countryCode: "US",
    currencyCode: "USD",
    ...extra,
  };
}

function bucketOf(tenantId: string, cartToken: string): string {
  const assignment = assignExperimentBucket({
    tenantSecret: SUBJECT_KEY.reveal(),
    tenantId,
    subjectToken: cartToken,
    experiment: {
      experimentId: EXPERIMENT,
      status: "running",
      variants: [
        { variantKey: "control", weight: 20, isHoldout: true },
        { variantKey: "monetize_upsell", weight: 80, isHoldout: false },
      ],
    },
  });
  if (!assignment.assigned) throw new Error("unassigned");
  return assignment.variantKey;
}

function findCart(tenantId: string, variantKey: string): string {
  for (let i = 0; i < 1000; i++) {
    const token = `cart-${variantKey}-${i}`;
    if (bucketOf(tenantId, token) === variantKey) return token;
  }
  throw new Error(`no cart lands in ${variantKey}`);
}

async function readRender(res: Response): Promise<CheckoutBlocksResponse> {
  expect(res.status).toBe(200);
  return CheckoutBlocksResponseSchema.parse(JSON.parse(await readSigned(res)));
}

/** Inserts a block row directly, for shapes the pilot profile does not carry. */
async function insertBlock(
  h: Harness,
  tenantId: string,
  block: Record<string, unknown> & {
    key: string;
    surface: string;
    slot: string;
    blockType: string;
  },
): Promise<void> {
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.blocks
         (workspace_id, key, surface, slot, block_type, ruleset_key, display_order, enabled, config_json)
       values ($1, $2, $3, $4, $5, $6, 1, true, $7::jsonb)`,
      [
        tenantId,
        block.key,
        block.surface,
        block.slot,
        block.blockType,
        typeof block["rulesetKey"] === "string" ? block["rulesetKey"] : null,
        JSON.stringify({ displayOrder: 1, enabled: true, ...block }),
      ],
    );
  });
}

const ofType = <T extends CheckoutBlock["type"]>(
  blocks: readonly CheckoutBlock[],
  type: T,
): Array<Extract<CheckoutBlock, { type: T }>> =>
  blocks.filter((b): b is Extract<CheckoutBlock, { type: T }> => b.type === type);

describe("POST /v1/checkout-blocks/render (signed CHECKOUTBLOCKS1, PG18 FORCE RLS)", () => {
  let h: Harness;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    h = await createHarness();
    tenantA = await h.provisionTenant("4001", true);
    tenantB = await h.provisionTenant("4002", false);
    // Co-purchase graph for tenant A: product 1 is bought with variants 6 and 2.
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      for (const [variant, confidence] of [
        [6, 0.6],
        [2, 0.5],
        [9, 0.1],
      ] as const) {
        await client.query(
          `insert into convert.copurchase_edges
             (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence, lift)
           values ($1, $2, $3, $4, 5, 0.1, $5, 1.2)`,
          [tenantA, P(1), P(variant), V(variant), confidence],
        );
      }
    });
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("buckets Thank-You carts deterministically into upsell_offer vs control_holdout", async () => {
    const treatedCart = findCart(tenantA, "monetize_upsell");
    const holdoutCart = findCart(tenantA, "control");
    const lines = [personalizedLine(1), personalizedLine(2)];

    const treated = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, THANK_YOU, treatedCart, lines),
      ),
    );
    expect(treated.contract).toBe("CHECKOUTBLOCKS1");
    expect(treated.failOpen).toBe(false);
    expect(ofType(treated.blocks, "control_holdout")).toEqual([]);
    const [upsell] = ofType(treated.blocks, "upsell_offer");
    expect(upsell).toMatchObject({
      blockKey: "blk_thank_you_monetize_upsell",
      heading: "Add Another Personalized Adventure (20% Off)",
      ctaLabel: "Add to order",
      experiment: {
        experimentId: EXPERIMENT,
        variantKey: "monetize_upsell",
        sourceApp: "archway-convert",
      },
    });
    // Co-purchase picks V6 (V2 is already in the cart; V9 is below minConfidence 0.2).
    expect(upsell!.offers.map((o) => o.variantId)).toEqual([V(6)]);
    expect(upsell!.offers[0]).toMatchObject({
      productId: P(6),
      title: "Story 6",
      priceCents: 2006,
      currencyCode: "USD",
      badge: "Frequently Bought Together",
    });

    const holdout = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, THANK_YOU, holdoutCart, lines),
      ),
    );
    expect(ofType(holdout.blocks, "upsell_offer")).toEqual([]);
    expect(ofType(holdout.blocks, "control_holdout")).toEqual([
      {
        type: "control_holdout",
        blockKey: "blk_thank_you_monetize_holdout",
        experiment: {
          experimentId: EXPERIMENT,
          variantKey: "control",
          sourceApp: "archway-convert",
        },
      },
    ]);

    // Re-rendering is deterministic and records exactly one exposure per cart.
    const again = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, THANK_YOU, holdoutCart, lines),
      ),
    );
    expect(again.blocks).toEqual(holdout.blocks);

    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const res = await client.query<{
        variant_key: string;
        is_holdout: boolean;
        surface: string;
        subject_token_hash: string;
        cart_token_hash: string;
      }>(
        "select variant_key, is_holdout, surface, subject_token_hash, cart_token_hash from convert.experiment_exposures order by variant_key",
      );
      expect(res.rows.map((r) => [r.variant_key, r.is_holdout, r.surface])).toEqual([
        ["control", true, "thank_you"],
        ["monetize_upsell", false, "thank_you"],
      ]);
      for (const row of res.rows) {
        expect(row.subject_token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(row.cart_token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(row.subject_token_hash).not.toBe(row.cart_token_hash);
      }
      const rollup = await client.query<{ variant_key: string; impressions: string }>(
        `select variant_key, impressions::text from convert.events_rollup_daily
         where experiment_key = $1 order by variant_key`,
        [EXPERIMENT],
      );
      expect(rollup.rows).toEqual([
        { variant_key: "control", impressions: "1" },
        { variant_key: "monetize_upsell", impressions: "1" },
      ]);
    });

    // Experiment views are counted once per exposure: the holdout re-render emitted no second view.
    const viewed = h.hostPort.events.filter(
      (e) => e.eventName === "checkout_block_viewed" && e.properties["experimentKey"] !== undefined,
    );
    expect(viewed.map((e) => e.properties["blockKey"]).toSorted()).toEqual([
      "blk_thank_you_monetize_holdout",
      "blk_thank_you_monetize_upsell",
    ]);
    expect(viewed[0]!.properties).toMatchObject({ currencyCode: "USD", subtotalCents: 6000 });
    expect(JSON.stringify(h.hostPort.events)).not.toContain(holdoutCart);
  });

  it("falls back to static offers, excludes in-cart variants, and caps offers at 3", async () => {
    const cart = findCart(tenantA, "monetize_upsell");
    // No co-purchase edges for product 4, so the fallback static_variants [V4, V5] applies; V4 is in the cart.
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, THANK_YOU, `${cart}`, [personalizedLine(4)]),
      ),
    );
    const [upsell] = ofType(res.blocks, "upsell_offer");
    expect(upsell!.offers).toEqual([
      {
        variantId: V(5),
        productId: P(5),
        title: "Story 5",
        priceCents: 2005,
        currencyCode: "USD",
        badge: "Top Pick",
        discountPercent: 20,
        customAttributes: [],
      },
    ]);
    for (const block of ofType(res.blocks, "upsell_offer")) {
      expect(block.offers.length).toBeLessThanOrEqual(3);
      for (const offer of block.offers) {
        expect([V(4)]).not.toContain(offer.variantId);
      }
    }
  });

  it("renders the Checkout Softcover -> Hardcover upgrade and hides it once the hardcover is in the cart", async () => {
    const softcover: Line = {
      lineId: "soft",
      productId: P(2),
      variantId: V(2),
      quantity: 1,
      unitPriceCents: 2500,
      tags: ["softcover"],
    };
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, CHECKOUT, "cart-upgrade", [softcover]),
      ),
    );
    expect(res.blocks).toEqual([
      {
        type: "upsell_offer",
        blockKey: "blk_checkout_hardcover_upgrade",
        heading: "Upgrade to Collector Hardcover?",
        ctaLabel: "Upgrade",
        offers: [
          {
            variantId: V(3),
            productId: P(3),
            title: "Story 3",
            priceCents: 2003,
            currencyCode: "USD",
            badge: "Upgrade to Collector Hardcover",
            upgradeFromVariantId: V(2),
            priceDeltaCents: 1000,
            customAttributes: [],
          },
        ],
      },
    ]);

    const hardcover: Line = { ...softcover, lineId: "hard", variantId: V(3), tags: ["hardcover"] };
    const withHardcover = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, CHECKOUT, "cart-upgrade-2", [softcover, hardcover]),
      ),
    );
    expect(withHardcover.blocks).toEqual([]);
  });

  it("renders the attribution survey_card for new customers only", async () => {
    const cart = findCart(tenantA, "control");
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, THANK_YOU, cart, [personalizedLine(1)], {
          orderId: "gid://shopify/Order/9001",
          customer: { orderCount: 1 },
        }),
      ),
    );
    const [survey] = ofType(res.blocks, "survey_card");
    expect(survey).toMatchObject({
      blockKey: "blk_thank_you_attribution_survey",
      surveyKey: "srv_post_purchase_attribution",
      prompt: "How did you hear about us?",
      allowOther: true,
      otherLabel: "Other",
    });
    expect(survey!.options.map((o) => o.key).toSorted()).toEqual([
      "facebook",
      "friend_family",
      "google_search",
      "instagram",
      "podcast",
      "tiktok",
    ]);
    expect(res.blocks.map((b) => b.type)).toEqual(["control_holdout", "survey_card"]);

    const returning = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, THANK_YOU, cart, [personalizedLine(1)], {
          customer: { orderCount: 4 },
        }),
      ),
    );
    expect(ofType(returning.blocks, "survey_card")).toEqual([]);
  });

  it("counts a rendered survey once and excludes tagged orders from both display and impressions", async () => {
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      await client.query("update convert.survey_questions set exclude_order_tags=ARRAY['renewal']");
    });
    const render = async (orderId: string, orderTags: string[]) =>
      readRender(
        await h.signedPost(
          "/v1/checkout-blocks/render",
          renderBody(tenantA, THANK_YOU, "cart-exclusion", [], { orderId, orderTags }),
        ),
      );
    expect(ofType((await render("9101", ["renewal"])).blocks, "survey_card")).toHaveLength(0);
    for (let i = 0; i < 2; i++)
      expect(ofType((await render("9102", ["new"])).blocks, "survey_card")).toHaveLength(1);
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      expect(
        (
          await client.query(
            "select order_id, slot, surface from convert.survey_impressions where order_id in ($1,$2)",
            ["gid://shopify/Order/9101", "gid://shopify/Order/9102"],
          )
        ).rows,
      ).toEqual([{ order_id: "gid://shopify/Order/9102", slot: THANK_YOU, surface: "thank_you" }]);
    });
  });

  it("renders Thank-You for an OrderIdentity GID under the canonical Order GID", async () => {
    const res = await h.signedPost(
      "/v1/checkout-blocks/render",
      renderBody(tenantA, THANK_YOU, "cart-order-identity", [], {
        orderId: "gid://shopify/OrderIdentity/9111",
      }),
    );
    expect(res.status).toBe(200);
    expect(ofType((await readRender(res)).blocks, "survey_card")).toHaveLength(1);
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      expect(
        (
          await client.query(
            "select order_id from convert.survey_impressions where order_id like '%/9111'",
          )
        ).rows,
      ).toEqual([{ order_id: "gid://shopify/Order/9111" }]);
    });
  });

  it("renders post-checkout without countryCode and fails closed country-targeted surveys", async () => {
    const render = async (orderId: string, extra: Record<string, unknown>) => {
      const { countryCode: _, ...body } = renderBody(tenantA, THANK_YOU, "cart-no-country", [], {
        orderId,
      });
      return h.signedPost("/v1/checkout-blocks/render", { ...body, ...extra });
    };
    const untargeted = await render("9121", {});
    expect(untargeted.status).toBe(200);
    expect(ofType((await readRender(untargeted)).blocks, "survey_card")).toHaveLength(1);

    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      await client.query("update convert.survey_questions set target_countries='{US}'");
    });
    try {
      const omitted = await render("9122", {});
      expect(omitted.status).toBe(200);
      expect(ofType((await readRender(omitted)).blocks, "survey_card")).toHaveLength(0);
      const us = await render("9123", { countryCode: "US" });
      expect(ofType((await readRender(us)).blocks, "survey_card")).toHaveLength(1);
    } finally {
      await withTenantTransaction(h.db.pool, tenantA, async (client) => {
        await client.query("update convert.survey_questions set target_countries='{}'");
      });
    }
    for (const countryCode of ["us", "USA", "", null, 1]) {
      expect((await render("9124", { countryCode })).status, String(countryCode)).toBe(400);
    }
  });

  it("keeps the card and exposure when an impression cannot acquire its lock", async () => {
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      await client.query("lock table convert.survey_impressions in share mode");
      const response = await readRender(
        await h.signedPost(
          "/v1/checkout-blocks/render",
          renderBody(tenantA, THANK_YOU, "cart-contention", [], { orderId: "9103" }),
        ),
      );
      expect(response.failOpen).toBe(false);
      expect(ofType(response.blocks, "survey_card")).toHaveLength(1);
    });
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const order = ["gid://shopify/Order/9103"];
      expect(
        (await client.query("select 1 from convert.survey_impressions where order_id=$1", order))
          .rowCount,
      ).toBe(0);
      expect(
        (await client.query("select 1 from convert.experiment_exposures where order_id=$1", order))
          .rowCount,
      ).toBe(1);
    });
  });

  it("rejects unsigned, mis-signed, and tampered requests with 401 before touching data", async () => {
    const body = renderBody(tenantA, THANK_YOU, "cart-401", [personalizedLine(1)]);
    const raw = JSON.stringify(body);
    const ts = nowSeconds();
    const unsigned = await h.app.request("/v1/checkout-blocks/render", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    expect(unsigned.status).toBe(401);
    const wrongKey = await h.signedPost("/v1/checkout-blocks/render", body, {
      secret: new Secret("not-the-provider-secret-0123456789"),
    });
    expect(wrongKey.status).toBe(401);
    const tampered = await h.app.request("/v1/checkout-blocks/render", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-archway-timestamp": ts,
        "x-archway-signature": `v1=${createHmac("sha256", PROVIDER_SECRET.reveal()).update(`${ts}.${raw}`).digest("hex")}`,
      },
      body: raw.replace("cart-401", "cart-402"),
    });
    expect(tampered.status).toBe(401);
    expect(await tampered.json()).toEqual({ error: "invalid_signature" });
  });

  it("refuses oversized bodies with 413 before verifying or parsing them", async () => {
    const res = await h.signedPost("/v1/checkout-blocks/render", {
      ...renderBody(tenantA, THANK_YOU, "cart-huge", [personalizedLine(1)]),
      padding: "x".repeat(300 * 1024),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
  });

  it("rejects malformed requests with 400, including PII-bearing customer fields", async () => {
    const res = await h.signedPost("/v1/checkout-blocks/render", {
      ...renderBody(tenantA, THANK_YOU, "cart-bad", [personalizedLine(1)]),
      customer: { email: "buyer@example.com" },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });

    for (const extra of [
      { slot: "Thank You!" },
      { slot: "thank_you\u0000" },
      { slot: "" },
      { orderId: "buyer@example.com" },
      { orderId: "123-45-6789" },
    ]) {
      const bad = await h.signedPost("/v1/checkout-blocks/render", {
        ...renderBody(tenantA, THANK_YOU, "cart-bad", [personalizedLine(1)]),
        ...extra,
      });
      expect(bad.status, JSON.stringify(extra)).toBe(400);
    }
  });

  it("hides the survey once answered, whichever form of the order id each side used", async () => {
    const cart = findCart(tenantA, "control");
    const submitted = await h.signedPost("/v1/surveys/submit", {
      tenantId: tenantA,
      surveyKey: "srv_post_purchase_attribution",
      orderId: "9101",
      selectedOptionKey: "tiktok",
    });
    expect(submitted.status).toBe(200);
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, THANK_YOU, cart, [personalizedLine(1)], {
          orderId: "gid://shopify/Order/9101",
          customer: { orderCount: 1 },
        }),
      ),
    );
    expect(ofType(res.blocks, "survey_card")).toEqual([]);
  });

  it("holds no transaction during the catalog lookup and batches it into one abortable call", async () => {
    const cart = findCart(tenantA, "monetize_upsell");
    h.hostPort.delayCatalog(300);
    const calls = h.hostPort.catalogCalls.length;
    const admin = new pg.Client({ connectionString: h.db.connectionString });
    await admin.connect();
    try {
      const pending = h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantA, THANK_YOU, cart, [personalizedLine(1)]),
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      const open = await admin.query<{ n: string }>(
        `select count(*)::text as n from pg_stat_activity
         where datname = current_database() and state like 'idle in transaction%'`,
      );
      expect(open.rows[0]?.n).toBe("0");
      const res = await readRender(await pending);
      expect(res.failOpen).toBe(false);
    } finally {
      h.hostPort.delayCatalog(0);
      await admin.end();
    }
    const made = h.hostPort.catalogCalls.slice(calls);
    expect(made).toHaveLength(1);
    expect(made[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(made[0]!.signal!.aborted).toBe(false);
  });

  it("isolates tenants under RLS: tenant B sees neither A's blocks nor A's exposures", async () => {
    const cart = findCart(tenantA, "monetize_upsell");
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantB, THANK_YOU, cart, [personalizedLine(1)]),
      ),
    );
    expect(res).toEqual({
      contract: "CHECKOUTBLOCKS1",
      tenantId: tenantB,
      slot: THANK_YOU,
      failOpen: false,
      blocks: [],
    });
    await withTenantTransaction(h.db.pool, tenantB, async (client) => {
      for (const table of [
        "experiment_exposures",
        "events_rollup_daily",
        "blocks",
        "copurchase_edges",
      ]) {
        const rows = await client.query(`select 1 from convert.${table}`);
        expect(rows.rows, table).toEqual([]);
      }
    });
  });
});

describe("render deadline", () => {
  let h: Harness;
  let tenantId: string;

  beforeAll(async () => {
    h = await createHarness({ renderTimeoutMs: 100 });
    tenantId = await h.provisionTenant("4101", true);
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("fails open with a signed empty response inside the budget and records no phantom exposure", async () => {
    h.hostPort.delayCatalog(400);
    const cart = findCart(tenantId, "monetize_upsell");
    const started = performance.now();
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantId, THANK_YOU, cart, [personalizedLine(4)]),
      ),
    );
    const elapsed = performance.now() - started;
    expect(res).toEqual({
      contract: "CHECKOUTBLOCKS1",
      tenantId,
      slot: THANK_YOU,
      failOpen: true,
      blocks: [],
    });
    expect(elapsed).toBeLessThan(400);
    expect(h.hostPort.catalogCalls.at(-1)?.signal?.aborted).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 600));
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const rows = await client.query("select 1 from convert.experiment_exposures");
      expect(rows.rows).toEqual([]);
    });
  });

  it("clamps any configured budget to the 800ms ceiling", async () => {
    const slow = await createHarness({ renderTimeoutMs: 5000 });
    try {
      const id = await slow.provisionTenant("4102", true);
      slow.hostPort.delayCatalog(1500);
      const started = performance.now();
      const res = await readRender(
        await slow.signedPost(
          "/v1/checkout-blocks/render",
          renderBody(id, THANK_YOU, findCart(id, "monetize_upsell"), [personalizedLine(4)]),
        ),
      );
      expect(res.failOpen).toBe(true);
      expect(performance.now() - started).toBeLessThan(1200);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } finally {
      await slow.db.drop();
    }
  });

  it("fails open without a committed exposure or a leaked client when the exposure write misses the deadline", async () => {
    const cart = findCart(tenantId, "monetize_upsell");
    // Another session holds the same exposure key uncommitted, so the render's insert waits past its budget.
    const blocker = new pg.Client({ connectionString: h.db.connectionString });
    await blocker.connect();
    try {
      await blocker.query("begin");
      await blocker.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, slot)
         values ($1, $2, 'monetize_upsell', $3, $4)`,
        [
          tenantId,
          EXPERIMENT,
          computeExposureHash(SUBJECT_KEY.reveal(), tenantId, EXPERIMENT, cart),
          THANK_YOU,
        ],
      );
      const res = await readRender(
        await h.signedPost("/v1/checkout-blocks/render", renderBody(tenantId, THANK_YOU, cart, [])),
      );
      expect(res.failOpen).toBe(true);
      expect(res.blocks).toEqual([]);
    } finally {
      await blocker.query("rollback");
      await blocker.end();
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const exposures = await h.db.pool.query("select 1 from convert.experiment_exposures");
    expect(exposures.rows).toEqual([]);
    expect(h.db.pool.totalCount - h.db.pool.idleCount).toBe(0);
  });
});

describe("RenderLatch", () => {
  it("lets the deadline win only while the render is pending", () => {
    const latch = new RenderLatch();
    expect(latch.abort()).toBe(true);
    expect(latch.aborted).toBe(true);
    expect(() => latch.beginCommit()).toThrow(RenderDeadlineError);
  });

  it("keeps a render that began committing from failing open", () => {
    const latch = new RenderLatch();
    latch.beginCommit();
    expect(latch.abort()).toBe(false);
    expect(latch.aborted).toBe(false);
  });
});

describe("offer selection and experiment lifecycle", () => {
  let h: Harness;
  let tenantId: string;

  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("4201", true);
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("checks availability across the candidate pool before cutting to maxItems", async () => {
    await insertBlock(h, tenantId, {
      key: "blk_pool_test",
      surface: "checkout",
      slot: "pool_test",
      blockType: "upsell_offer",
      heading: "More stories",
      ctaLabel: "Add",
      maxItems: 2,
      // V7 is unavailable and V8 is unknown to the catalog; both rank above the available picks.
      variantIds: [V(7), V(8), V(5)],
      customAttributes: [{ key: "_source", value: "pool" }],
    });
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantId, "pool_test", "cart-pool", [personalizedLine(1)]),
      ),
    );
    const [upsell] = ofType(res.blocks, "upsell_offer");
    expect(upsell!.offers.map((o) => [o.variantId, o.customAttributes])).toEqual([
      [V(5), [{ key: "_source", value: "pool" }]],
    ]);
  });

  it("bounds offer titles at 2,048 code points and cuts a longer catalog title so the extension keeps the block", async () => {
    const atLimit = "\u{1F4DA}".repeat(2_048);
    const overLimit = `${atLimit}x`;
    expect(
      UpsellOfferSchema.safeParse({ variantId: V(5), title: atLimit, customAttributes: [] })
        .success,
    ).toBe(true);
    expect(
      UpsellOfferSchema.safeParse({ variantId: V(5), title: overLimit, customAttributes: [] })
        .success,
    ).toBe(false);

    await insertBlock(h, tenantId, {
      key: "blk_long_title",
      surface: "checkout",
      slot: "long_title",
      blockType: "upsell_offer",
      heading: "More stories",
      ctaLabel: "Add",
      maxItems: 1,
      variantIds: [V(5)],
      customAttributes: [],
    });
    const resolve = h.hostPort.resolveCatalogVariants.bind(h.hostPort);
    h.hostPort.resolveCatalogVariants = async (input) =>
      (await resolve(input)).map((variant) => ({ ...variant, title: overLimit }));
    let res: CheckoutBlocksResponse;
    try {
      res = await readRender(
        await h.signedPost(
          "/v1/checkout-blocks/render",
          renderBody(tenantId, "long_title", "cart-long-title", [personalizedLine(1)]),
        ),
      );
    } finally {
      h.hostPort.resolveCatalogVariants = resolve;
    }
    const [upsell] = ofType(res.blocks, "upsell_offer");
    expect(upsell!.offers[0]!.title).toBe(atLimit);
    const parsed = parseCheckoutBlock(upsell);
    expect(parsed).toMatchObject({
      type: "upsell_offer",
      offers: [{ variantId: V(5), title: atLimit }],
    });
  });

  it("fails closed for country_code rules, including negated groups, when a post-checkout render omits countryCode", async () => {
    const leaf = (operator: string) => ({ type: "country_code", operator, countries: ["US"] });
    const rule = (id: string, conditions: unknown[]) => ({
      id,
      match: "all",
      conditions,
      action: { type: "static_variants", variantIds: [V(5)] },
    });
    const rulesets: Record<string, unknown[]> = {
      rs_country_not_in: [rule("not-in", [leaf("not_in")])],
      rs_country_in: [rule("in", [leaf("in")])],
      rs_country_all_not_in: [
        rule("all", [{ type: "group", match: "all", conditions: [leaf("not_in")] }]),
      ],
      rs_country_any_not_in: [
        rule("any", [{ type: "group", match: "any", conditions: [leaf("not_in"), leaf("in")] }]),
      ],
      rs_country_nor_in: [rule("nor", [{ type: "group", match: "not", conditions: [leaf("in")] }])],
    };
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      for (const [key, rules] of Object.entries(rulesets)) {
        await client.query(
          "insert into convert.rulesets(workspace_id,key,name,definition_json,enabled) values ($1,$2,$2,$3,true)",
          [tenantId, key, { id: key, name: key, version: 1, enabled: true, rules }],
        );
      }
    });
    for (const rulesetKey of Object.keys(rulesets)) {
      await insertBlock(h, tenantId, {
        key: `blk_${rulesetKey}`,
        surface: "thank_you",
        slot: `slot_${rulesetKey}`,
        blockType: "upsell_offer",
        heading: "More stories",
        ctaLabel: "Add",
        maxItems: 1,
        rulesetKey,
      });
    }
    const render = async (rulesetKey: string, countryCode?: string) => {
      const { countryCode: _, ...body } = renderBody(
        tenantId,
        `slot_${rulesetKey}`,
        `cart-${rulesetKey}-${countryCode ?? "none"}`,
        [personalizedLine(1)],
        { orderId: "gid://shopify/Order/9201" },
      );
      const res = await h.signedPost("/v1/checkout-blocks/render", {
        ...body,
        ...(countryCode ? { countryCode } : {}),
      });
      expect(res.status).toBe(200);
      return ofType((await readRender(res)).blocks, "upsell_offer");
    };
    for (const rulesetKey of Object.keys(rulesets)) {
      expect(await render(rulesetKey), rulesetKey).toEqual([]);
    }
    expect(await render("rs_country_not_in", "CA")).toHaveLength(1);
    expect(await render("rs_country_in", "US")).toHaveLength(1);
    expect(await render("rs_country_nor_in", "CA")).toHaveLength(1);
    expect(await render("rs_country_nor_in", "US")).toEqual([]);
  });

  it("merges block attributes under rule attributes on ruleset-backed upsell blocks", async () => {
    await insertBlock(h, tenantId, {
      key: "blk_attr_test",
      surface: "checkout",
      slot: "attr_test",
      blockType: "upsell_offer",
      heading: "Gift wrap?",
      ctaLabel: "Add",
      maxItems: 1,
      rulesetKey: "rs_cart_gift_wrap",
      customAttributes: [
        { key: "_source", value: "checkout_addon" },
        { key: "_gift_wrap", value: "block" },
      ],
    });
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantId, "attr_test", "cart-attr", [
          { ...personalizedLine(4), attributes: [] },
        ]),
      ),
    );
    const [upsell] = ofType(res.blocks, "upsell_offer");
    expect(upsell!.offers).toHaveLength(1);
    expect(upsell!.offers[0]!.customAttributes).toEqual([
      { key: "_source", value: "checkout_addon" },
      { key: "_gift_wrap", value: "true" },
    ]);
  });

  it("renders a concluded experiment's winner untagged and records no exposure for it", async () => {
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `update convert.experiments set status = 'concluded', winner_variant_key = 'monetize_upsell'
         where key = $1`,
        [EXPERIMENT],
      );
    });
    const before = h.hostPort.events.length;
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantId, THANK_YOU, findCart(tenantId, "control"), [personalizedLine(1)]),
      ),
    );
    const [upsell] = ofType(res.blocks, "upsell_offer");
    expect(upsell).toBeDefined();
    expect(upsell!.experiment).toBeUndefined();
    expect(ofType(res.blocks, "control_holdout")).toEqual([]);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const exposures = await client.query("select 1 from convert.experiment_exposures");
      expect(exposures.rows).toEqual([]);
      const rollups = await client.query("select 1 from convert.events_rollup_daily");
      expect(rollups.rows).toEqual([]);
    });
    const viewed = h.hostPort.events
      .slice(before)
      .filter((e) => e.eventName === "checkout_block_viewed");
    expect(viewed.some((e) => e.properties["experimentKey"] !== undefined)).toBe(false);
  });

  it("records signed checkout-block view and interaction beacons via POST /v1/checkout-blocks/event", async () => {
    const before = h.hostPort.events.length;
    const viewedRes = await h.signedPost("/v1/checkout-blocks/event", {
      tenantId,
      cartToken: "cart-beacon-1",
      slot: THANK_YOU,
      surface: "thank_you",
      blockKey: "blk_thank_you_monetize_upsell",
      event: "view",
    });
    expect(viewedRes.status).toBe(200);
    expect(await viewedRes.json()).toEqual({ status: "recorded" });

    const clickedRes = await h.signedPost("/v1/checkout-blocks/event", {
      tenantId,
      cartToken: "cart-beacon-1",
      slot: THANK_YOU,
      surface: "thank_you",
      blockKey: "blk_thank_you_monetize_upsell",
      event: "accept",
      variantId: V(4),
    });
    expect(clickedRes.status).toBe(200);
    const emitted = h.hostPort.events.slice(before);
    expect(emitted.map((e) => e.eventName)).toEqual([
      "checkout_block_viewed",
      "checkout_block_interacted",
    ]);
    expect(emitted[0]!.properties).toMatchObject({
      slot: THANK_YOU,
      surface: "thank_you",
      blockKey: "blk_thank_you_monetize_upsell",
      interaction: "view",
    });
    expect(emitted[1]!.properties).toMatchObject({
      slot: THANK_YOU,
      surface: "thank_you",
      blockKey: "blk_thank_you_monetize_upsell",
      interaction: "accept",
      variantId: V(4),
    });

    const invalid = await h.signedPost("/v1/checkout-blocks/event", {
      tenantId,
      cartToken: "cart-beacon-1",
      slot: THANK_YOU,
      surface: "thank_you",
      blockKey: "blk_thank_you_monetize_upsell",
      event: "unknown",
    });
    expect(invalid.status).toBe(400);

    const piiVariant = await h.signedPost("/v1/checkout-blocks/event", {
      tenantId,
      cartToken: "cart-beacon-1",
      slot: THANK_YOU,
      surface: "thank_you",
      blockKey: "blk_thank_you_monetize_upsell",
      event: "accept",
      variantId: "buyer@example.com",
    });
    expect(piiVariant.status).toBe(400);
  });

  it("returns no blocks for a tenant that is not active", async () => {
    await h.db.pool.query("update convert.tenants set status = 'paused' where workspace_id = $1", [
      tenantId,
    ]);
    const res = await readRender(
      await h.signedPost(
        "/v1/checkout-blocks/render",
        renderBody(tenantId, "pool_test", "cart-paused", [personalizedLine(1)]),
      ),
    );
    expect(res).toMatchObject({ failOpen: false, blocks: [] });
  });
});
