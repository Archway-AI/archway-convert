import { createHmac, randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { verifyShopifyPostPurchaseToken } from "@archwayai/convert-post-purchase";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EvaluationContextSchema } from "../src/contract.ts";
import { SHOPIFY_EXTENSION_ORIGIN } from "../src/index.ts";
import { shopifySessionContext } from "../src/routes/post-purchase.ts";
import { createHarness, P, V, type Harness } from "./support/harness.ts";

const API_KEY = "shopify-api-key-" + randomUUID();
const APP_SECRET = "shopify-app-secret-" + randomUUID();

type Money = { amount: string; currencyCode: string };
const usd = (amount: string): Money => ({ amount, currencyCode: "USD" });
const cad = (amount: string): Money => ({ amount, currencyCode: "CAD" });
const line = (n: number, quantity: number, totalPriceSet: Record<string, Money> | undefined) => ({
  product: { id: 2_000_000_000 + n, variant: { id: 1_000_000_000 + n } },
  quantity,
  ...(totalPriceSet && { totalPriceSet }),
});

/** $40.00 (2 × $20.00) + $5.50 merchandise = $45.50; with $5.00 shipping and $4.00 tax the order is $54.50. */
const merchandise4550 = {
  totalPriceSet: { shopMoney: usd("54.50") },
  lineItems: [line(1, 2, { shopMoney: usd("40.00") }), line(5, 1, { shopMoney: usd("5.50") })],
};
/** The same purchase in a USD shop paid in CAD; one line carries shop money only. */
const presentedInCad = {
  totalPriceSet: { shopMoney: usd("54.50"), presentmentMoney: cad("87.56") },
  lineItems: [
    line(1, 2, { shopMoney: usd("40.00"), presentmentMoney: cad("64.27") }),
    line(5, 1, { shopMoney: usd("5.50") }),
  ],
};
/** Three units totalling $10.00: each $3.33⅓. */
const indivisible = {
  totalPriceSet: { shopMoney: usd("12.00") },
  lineItems: [line(1, 3, { shopMoney: usd("10.00") })],
};

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function purchaseToken(
  nowMs: number,
  referenceId: string,
  shop: string,
  initialPurchase: Record<string, unknown>,
): string {
  const input =
    b64({ alg: "HS256" }) +
    "." +
    b64({
      iss: "shopify",
      sub: referenceId,
      jti: randomUUID(),
      iat: Math.floor(nowMs / 1000),
      input_data: { initialPurchase: { referenceId, ...initialPurchase }, shop: { domain: shop } },
    });
  return input + "." + createHmac("sha256", APP_SECRET).update(input).digest("base64url");
}

const emptyContext = { cart: { currencyCode: "USD", subtotalCents: 0, lines: [] } };
const funnel = {
  key: "recommend",
  enabled: true,
  blockType: "post_purchase_funnel",
  surface: "post_purchase",
  slot: "purchase.checkout.post-purchase.render",
  displayOrder: 0,
  steps: [{ stepKey: "first", heading: "One more item", rulesetKey: "items", timerSeconds: 60 }],
};
const rulesetAt = (minCents: number) => ({
  id: "items",
  name: "Items",
  enabled: true,
  version: 1,
  rules: [
    {
      id: "match",
      match: "all",
      conditions: [{ type: "cart_subtotal", minCents }],
      action: { type: "static_variants", variantIds: [V(4)], discountPercent: 10 },
    },
  ],
});

describe("shopifySessionContext (shop-money cart reconstruction)", () => {
  const nowMs = Date.now();
  const claimsFor = (initialPurchase: Record<string, unknown>) => {
    const ref = randomUUID();
    return verifyShopifyPostPurchaseToken(
      purchaseToken(nowMs, ref, "unit.myshopify.com", initialPurchase),
      APP_SECRET,
      { expectedReferenceId: ref, nowMs },
    );
  };
  const reconstruct = (initialPurchase: Record<string, unknown>, raw: unknown = emptyContext) =>
    shopifySessionContext(EvaluationContextSchema.parse(raw), claimsFor(initialPurchase));

  it("sums merchandise lines, never the order total with shipping and tax", () => {
    expect(reconstruct(merchandise4550)?.cart).toMatchObject({
      currencyCode: "USD",
      subtotalCents: 4550,
    });
  });

  it("prices every line in shop money even when Shopify sent presentment money", () => {
    const cart = reconstruct(presentedInCad, {
      cart: { currencyCode: "CAD", subtotalCents: 7310, lines: [] },
    })?.cart;
    expect(cart?.currencyCode).toBe("USD");
    expect(cart?.subtotalCents).toBe(4550);
    expect(cart?.lines.map((l) => [l.variantId, l.quantity, l.unitPriceCents])).toEqual([
      [V(1), 2, 2000],
      [V(5), 1, 550],
    ]);
  });

  it("keeps the exact minor-unit subtotal when a line total does not divide by its quantity", () => {
    const cart = reconstruct(indivisible)?.cart;
    expect(cart?.subtotalCents).toBe(1000);
    expect(cart?.lines[0]?.unitPriceCents).toBe(333);
  });

  it("never prices a line in presentment money: presentment-only or mixed lines decline", () => {
    for (const purchase of [
      { lineItems: [line(1, 1, { presentmentMoney: cad("12.00") })] },
      {
        totalPriceSet: { presentmentMoney: cad("12.00") },
        lineItems: [line(1, 1, { presentmentMoney: cad("12.00") })],
      },
      {
        totalPriceSet: { shopMoney: usd("12.00") },
        lineItems: [line(1, 1, { presentmentMoney: cad("12.00") })],
      },
      {
        lineItems: [
          line(1, 1, { shopMoney: usd("10.00") }),
          line(5, 1, { presentmentMoney: usd("2.00") }),
        ],
      },
    ])
      expect(reconstruct(purchase), JSON.stringify(purchase)).toBeUndefined();
  });

  it("requires a supplied order totalPriceSet to carry shop money in the lines' currency", () => {
    const lineItems = [line(1, 1, { shopMoney: usd("10.00") })];
    expect(
      reconstruct({ totalPriceSet: { presentmentMoney: usd("12.00") }, lineItems }),
    ).toBeUndefined();
    expect(reconstruct({ totalPriceSet: { shopMoney: cad("12.00") }, lineItems })).toBeUndefined();
    expect(
      reconstruct({ totalPriceSet: { shopMoney: usd("12.00") }, lineItems })?.cart,
    ).toMatchObject({ currencyCode: "USD", subtotalCents: 1000 });
    for (const totalPriceSet of [{}, null, { shopMoney: { amount: "bad", currencyCode: "USD" } }])
      expect(
        reconstruct({ totalPriceSet, lineItems }),
        JSON.stringify(totalPriceSet),
      ).toBeUndefined();
    // An order total is optional; the lines alone price the cart.
    expect(reconstruct({ lineItems })?.cart).toMatchObject({ subtotalCents: 1000 });
  });

  it("fails closed on an unpriced line, mixed line currencies, a disagreeing order currency or no lines", () => {
    for (const purchase of [
      { lineItems: [line(1, 1, { shopMoney: usd("10.00") }), line(5, 1, undefined)] },
      { lineItems: [line(1, 1, { shopMoney: usd("10.00") }), line(5, 1, { shopMoney: cad("1") })] },
      {
        totalPriceSet: { shopMoney: cad("10.00") },
        lineItems: [line(1, 1, { shopMoney: usd("10.00") })],
      },
      { lineItems: [] },
    ])
      expect(reconstruct(purchase), JSON.stringify(purchase)).toBeUndefined();
  });

  it("declines, never falling back to the caller's body cart, when the token signs no lines", () => {
    const raw = {
      cart: {
        currencyCode: "USD",
        subtotalCents: 1500,
        lines: [
          { lineId: "l1", productId: P(1), variantId: V(1), quantity: 1, unitPriceCents: 1500 },
        ],
      },
    };
    expect(reconstruct({ destinationCountryCode: "CA" }, raw)).toBeUndefined();
    expect(reconstruct({ totalPriceSet: { shopMoney: usd("15.00") } }, raw)).toBeUndefined();
  });
});

describe("post-purchase bearer offers on shop-money merchandise subtotals", () => {
  let h: Harness;
  let clock: number;
  const tenants = new Map<number, { tenantId: string; shop: string }>();

  beforeAll(async () => {
    clock = Date.now();
    h = await createHarness({
      shopifyApiKey: API_KEY,
      shopifyAppSecret: new Secret(APP_SECRET),
      postPurchaseSigningKey: new Secret(randomUUID()),
      now: () => new Date(clock),
    });
    for (const minCents of [5000, 4500, 1000]) {
      const shop = `threshold-${minCents}.myshopify.com`;
      const tenantId = await h.provisionTenant(`threshold-${minCents}`, false);
      const ruleset = rulesetAt(minCents);
      await withTenantTransaction(h.db.pool, tenantId, async (client) => {
        await client.query(
          `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
           values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')`,
          [tenantId, shop],
        );
        await client.query(
          `insert into convert.rulesets (workspace_id,key,name,definition_json) values ($1,$2,$3,$4)`,
          [tenantId, ruleset.id, ruleset.name, ruleset],
        );
        await client.query(
          `insert into convert.blocks (workspace_id,key,surface,slot,block_type,config_json)
           values ($1,$2,$3,$4,$5,$6)`,
          [tenantId, funnel.key, funnel.surface, funnel.slot, funnel.blockType, funnel],
        );
      });
      tenants.set(minCents, { tenantId, shop });
    }
  });
  afterAll(async () => {
    await h.db.drop();
  });

  async function offer(
    minCents: number,
    initialPurchase: Record<string, unknown>,
    extra: Record<string, unknown> = {},
    context: unknown = emptyContext,
  ) {
    const { tenantId, shop } = tenants.get(minCents)!;
    const referenceId = randomUUID();
    const res = await h.app.request("/v1/post-purchase/offer", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${purchaseToken(clock, referenceId, shop, initialPurchase)}`,
        origin: SHOPIFY_EXTENSION_ORIGIN,
      },
      body: JSON.stringify({ tenantId, referenceId, funnelKey: funnel.key, context, ...extra }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      decision: string;
      offer?: { currencyCode: string; unitPriceCents: number; variantId: string };
    };
  }
  const complete = { decision: "complete", redirectTo: "/orders/thanks" };

  it("matches cart_subtotal on $45.50 of merchandise, not the $54.50 order with shipping and tax", async () => {
    expect(await offer(5000, merchandise4550)).toEqual(complete);
    expect(await offer(4500, merchandise4550)).toMatchObject({
      decision: "show",
      offer: { variantId: V(4) },
    });
  });

  it("serves shop-currency terms for a purchase presented in another currency", async () => {
    const cadBody = { cart: { currencyCode: "CAD", subtotalCents: 7310, lines: [] } };
    expect(await offer(5000, presentedInCad, {}, cadBody)).toEqual(complete);
    expect(await offer(4500, presentedInCad, {}, cadBody)).toMatchObject({
      decision: "show",
      offer: { variantId: V(4), currencyCode: "USD", unitPriceCents: 2004 },
    });
  });

  it("matches a $10.00 threshold on three units totalling exactly $10.00", async () => {
    expect(await offer(1000, indivisible)).toMatchObject({ decision: "show" });
  });

  it("drops catalog variants priced in another currency instead of relabelling them", async () => {
    const cadShop = { lineItems: [line(1, 1, { shopMoney: cad("50.00") })] };
    expect(await offer(1000, cadShop)).toEqual(complete);
  });

  it("declines a purchase whose token signs no lines, trusting no body cart", async () => {
    const inflated = {
      cart: {
        currencyCode: "USD",
        subtotalCents: 900_000,
        lines: [
          { lineId: "l1", productId: P(1), variantId: V(1), quantity: 1, unitPriceCents: 900_000 },
        ],
      },
    };
    expect(await offer(1000, {}, {}, inflated)).toEqual(complete);
    expect(
      await offer(1000, { totalPriceSet: { shopMoney: usd("9000.00") } }, {}, inflated),
    ).toEqual(complete);
  });

  it("declines presentment-only lines, mixed shop/presentment lines and an order total without shop money", async () => {
    for (const purchase of [
      { lineItems: [line(1, 1, { presentmentMoney: usd("20.00") })] },
      {
        lineItems: [
          line(1, 1, { shopMoney: usd("20.00") }),
          line(5, 1, { presentmentMoney: usd("20.00") }),
        ],
      },
      {
        totalPriceSet: { presentmentMoney: usd("20.00") },
        lineItems: [line(1, 1, { shopMoney: usd("20.00") })],
      },
    ])
      expect(await offer(1000, purchase), JSON.stringify(purchase)).toEqual(complete);
    // Control: the same signed line with shop money shows.
    expect(
      await offer(1000, { lineItems: [line(1, 1, { shopMoney: usd("20.00") })] }),
    ).toMatchObject({ decision: "show" });
  });

  it("declines a supplied but unusable order totalPriceSet, unlike an omitted one", async () => {
    const lineItems = [line(1, 1, { shopMoney: usd("20.00") })];
    for (const totalPriceSet of [
      {},
      null,
      "bad",
      { shopMoney: { amount: "bad", currencyCode: "USD" } },
    ])
      expect(
        await offer(1000, { totalPriceSet, lineItems }),
        JSON.stringify(totalPriceSet),
      ).toEqual(complete);
    // Control: the same signed lines with the order total omitted show.
    expect(await offer(1000, { lineItems })).toMatchObject({
      decision: "show",
      offer: { variantId: V(4) },
    });
  });

  it("fails closed on a purchase with an unpriced line or mixed currencies", async () => {
    expect(
      await offer(1000, {
        lineItems: [line(1, 1, { shopMoney: usd("20.00") }), line(5, 1, undefined)],
      }),
    ).toEqual(complete);
    expect(
      await offer(1000, {
        lineItems: [
          line(1, 1, { shopMoney: usd("20.00") }),
          line(5, 1, { shopMoney: cad("20.00") }),
        ],
      }),
    ).toEqual(complete);
  });

  it("ignores caller acceptedVariantIds on a bearer request", async () => {
    expect(await offer(1000, indivisible, { acceptedVariantIds: [V(4)] })).toMatchObject({
      decision: "show",
      offer: { variantId: V(4) },
    });
  });
});
