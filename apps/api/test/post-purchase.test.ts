import { Secret } from "@archwayai/convert-host";
import { createHmac, randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, readSigned, V, P, type Harness } from "./support/harness.ts";

const path = "/v1/post-purchase/offer";
const signPath = "/v1/post-purchase/sign-changeset";
const shopifyApiKey = randomUUID();
const shopifyAppSecret = randomUUID();
const referenceId = randomUUID();
const purchase = { referenceId, orderId: "123", funnelKey: "recommend" };
const context = {
  cart: { currencyCode: "USD", subtotalCents: 1500, lines: [] },
  catalog: [
    { productId: P(4), variantId: V(4), priceCents: 900, available: true, collectionIds: [] },
  ],
};
const funnel = {
  key: purchase.funnelKey,
  enabled: true,
  blockType: "post_purchase_funnel",
  surface: "post_purchase",
  slot: "purchase.checkout.post-purchase.render",
  displayOrder: 0,
  steps: [
    {
      stepKey: "first",
      heading: "One more item",
      subheading: "Special deal",
      rulesetKey: "items",
      timerSeconds: 60,
      declineNextStepKey: "downsell",
    },
    {
      stepKey: "downsell",
      heading: "Smaller companion",
      rulesetKey: "items",
      timerSeconds: 60,
    },
  ],
};
const ruleset = {
  id: "items",
  name: "Items",
  enabled: true,
  version: 1,
  rules: [
    {
      id: "match",
      match: "all",
      conditions: [{ type: "cart_subtotal", minCents: 500 }],
      action: { type: "static_variants", variantIds: [V(4)], discountPercent: 10 },
    },
  ],
};

function shopifyJwt(nowMs: number, ref: string = referenceId): string {
  const input = [
    { alg: "HS256" },
    { iat: Math.floor(nowMs / 1000), input_data: { initialPurchase: { referenceId: ref } } },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  return input + "." + createHmac("sha256", shopifyAppSecret).update(input).digest("base64url");
}

describe("signed post-purchase API", () => {
  let h: Harness;
  let tenantId: string;
  let other: string;
  let clock: number;
  beforeAll(async () => {
    clock = Date.now();
    h = await createHarness({
      shopifyApiKey,
      shopifyAppSecret: new Secret(shopifyAppSecret),
      postPurchaseSigningKey: new Secret(randomUUID()),
      now: () => new Date(clock),
    });
    tenantId = await h.provisionTenant("post-purchase", false);
    other = await h.provisionTenant("unconfigured", false);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.rulesets (tenant_id,key,name,definition_json) values ($1,$2,$3,$4)`,
        [tenantId, ruleset.id, ruleset.name, ruleset],
      );
      await client.query(
        `insert into convert.blocks (tenant_id,key,surface,slot,block_type,config_json)
        values ($1,$2,$3,$4,$5,$6)`,
        [tenantId, funnel.key, funnel.surface, funnel.slot, funnel.blockType, funnel],
      );
    });
  });
  afterAll(async () => {
    await h.db.drop();
  });

  async function show() {
    const result = await h.signedPost(path, { tenantId, ...purchase, context });
    expect(result.status).toBe(200);
    const data = JSON.parse(await readSigned(result)) as { offer: Record<string, unknown> };
    expect(data).toMatchObject({
      decision: "show",
      heading: "One more item",
      body: "Special deal",
      acceptLabel: "Add to order",
      declineLabel: "No thanks",
      timerSeconds: 60,
      declineNextStepKey: "downsell",
      // Authoritative host catalog price (2004 cents), NOT caller-injected fake 900 cents!
      offer: { variantId: V(4), discountPercent: 10, unitPriceCents: 2004 },
    });
    return data.offer;
  }
  it("evaluates the enabled ruleset and signs a matching purchase once with a Shopify input token", async () => {
    const offer = await show();
    const shopifyToken = shopifyJwt(clock);
    const result = await h.signedPost(signPath, { tenantId, ...purchase, offer, shopifyToken });
    expect(result.status).toBe(200);
    const { token, changeset } = JSON.parse(await readSigned(result)) as {
      token: string;
      changeset: unknown;
    };
    const [header, body, mac] = token.split(".");
    expect(mac).toBe(
      createHmac("sha256", shopifyAppSecret)
        .update(header + "." + body)
        .digest("base64url"),
    );
    expect(JSON.parse(Buffer.from(body!, "base64url").toString())).toEqual(changeset);
    expect(changeset).toMatchObject({
      iss: shopifyApiKey,
      sub: referenceId,
      changes: [
        {
          type: "add_variant",
          variantID: 1000000004,
          quantity: 1,
          discount: { value: 10, valueType: "percentage", title: "One more item" },
        },
      ],
    });
    // Replaying the same offer and token cannot mint a second changeset.
    const replay = await h.signedPost(signPath, { tenantId, ...purchase, offer, shopifyToken });
    expect(replay.status).toBe(409);
    expect(JSON.parse(await readSigned(replay))).toEqual({ error: "changeset_already_signed" });
  });
  it("refuses to sign without a Shopify input token", async () => {
    const offer = await show();
    const result = await h.signedPost(signPath, {
      tenantId,
      ...purchase,
      referenceId: randomUUID(),
      offer,
    });
    expect(result.status).toBe(401);
    expect(JSON.parse(await readSigned(result))).toEqual({ error: "missing_shopify_token" });
  });
  it("never falls back to the subject hash key when no dedicated signing key is configured", async () => {
    const bare = await createHarness({
      shopifyApiKey,
      shopifyAppSecret: new Secret(shopifyAppSecret),
    });
    try {
      for (const [url, body] of [
        [path, { tenantId, ...purchase, context }],
        [signPath, { tenantId, ...purchase, offer: {}, shopifyToken: "x" }],
      ] as const) {
        const result = await bare.signedPost(url, body);
        expect(result.status).toBe(503);
        expect(JSON.parse(await readSigned(result))).toEqual({
          error: "post_purchase_not_configured",
        });
      }
    } finally {
      await bare.db.drop();
    }
  });
  it("completes instead of offering across tenants, after expiry or before payment", async () => {
    for (const patch of [
      { tenantId: other },
      { paymentSucceeded: false },
      { stepStartedAt: clock - 60000 },
      { acceptedVariantIds: [V(4)] },
    ]) {
      const result = await h.signedPost(path, { tenantId, ...purchase, context, ...patch });
      expect(await result.json()).toEqual({ decision: "complete", redirectTo: "/orders/thanks" });
    }
  });
  it("rejects unsigned calls, changed terms, missing scope, invalid Shopify tokens and stale offers", async () => {
    for (const url of [path, signPath])
      expect((await h.app.request(url, { method: "POST" })).status).toBe(401);
    const offer = await show();
    const request = { tenantId, ...purchase, offer, shopifyToken: shopifyJwt(clock) };
    for (const patch of [
      { tenantId: other },
      { referenceId: randomUUID() },
      { orderId: "444" },
      { offer: { ...offer, discountPercent: 40 } },
    ]) {
      expect((await h.signedPost(signPath, { ...request, ...patch })).status).toBe(403);
    }
    expect((await h.signedPost(signPath, { ...request, shopifyToken: "invalid" })).status).toBe(
      401,
    );
    expect(
      (await h.signedPost(signPath, { ...request, shopifyToken: shopifyJwt(clock, randomUUID()) }))
        .status,
    ).toBe(401);
    clock += 60000;
    try {
      expect((await h.signedPost(signPath, request)).status).toBe(403);
    } finally {
      clock -= 60000;
    }
  });
});

describe("post-purchase changeset claim hardening", () => {
  let h: Harness;
  let tenantId: string;
  let clock: number;
  beforeAll(async () => {
    clock = Date.now();
    h = await createHarness({
      shopifyApiKey,
      shopifyAppSecret: new Secret(shopifyAppSecret),
      postPurchaseSigningKey: new Secret(randomUUID()),
      now: () => new Date(clock),
      // Production default: transport replay protection stays on.
      dedupeReplays: true,
    });
    tenantId = await h.provisionTenant("post-purchase-claims", false);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.rulesets (tenant_id,key,name,definition_json) values ($1,$2,$3,$4)`,
        [tenantId, ruleset.id, ruleset.name, ruleset],
      );
      await client.query(
        `insert into convert.blocks (tenant_id,key,surface,slot,block_type,config_json)
        values ($1,$2,$3,$4,$5,$6)`,
        [tenantId, funnel.key, funnel.surface, funnel.slot, funnel.blockType, funnel],
      );
    });
  });
  afterAll(async () => {
    await h.db.drop();
  });

  async function offerFor(reference: string): Promise<Record<string, unknown>> {
    const result = await h.signedPost(path, {
      tenantId,
      ...purchase,
      referenceId: reference,
      context,
    });
    expect(result.status).toBe(200);
    return (JSON.parse(await readSigned(result)) as { offer: Record<string, unknown> }).offer;
  }
  const ledgerRows = async (reference: string): Promise<number> =>
    Number(
      (
        await h.db.pool.query(
          "select count(*)::int as n from convert.post_purchase_changeset_ledger where tenant_id = $1 and reference_id = $2",
          [tenantId, reference],
        )
      ).rows[0].n,
    );

  it("separates transport replays (401) from ledger replays (409) under default dedupe", async () => {
    const reference = randomUUID();
    const offer = await offerFor(reference);
    const request = {
      tenantId,
      ...purchase,
      referenceId: reference,
      offer,
      shopifyToken: shopifyJwt(clock, reference),
    };
    const timestamp = String(Math.floor(Date.now() / 1000));
    expect((await h.signedPost(signPath, request, { timestamp })).status).toBe(200);
    const exact = await h.signedPost(signPath, request, { timestamp });
    expect(exact.status).toBe(401);
    expect(await exact.json()).toEqual({ error: "replayed_request" });
    const fresh = await h.signedPost(signPath, request, {
      timestamp: String(Number(timestamp) + 1),
    });
    expect(fresh.status).toBe(409);
    expect(JSON.parse(await readSigned(fresh))).toEqual({ error: "changeset_already_signed" });
  });

  it("refuses to claim a changeset once the tenant is uninstalled", async () => {
    const reference = randomUUID();
    const offer = await offerFor(reference);
    await h.db.pool.query(
      "update convert.tenants set status = 'uninstalled' where tenant_id = $1",
      [tenantId],
    );
    try {
      const result = await h.signedPost(signPath, {
        tenantId,
        ...purchase,
        referenceId: reference,
        offer,
        shopifyToken: shopifyJwt(clock, reference),
      });
      expect(result.status).toBe(403);
      expect(await ledgerRows(reference)).toBe(0);
    } finally {
      await h.db.pool.query("update convert.tenants set status = 'active' where tenant_id = $1", [
        tenantId,
      ]);
    }
  });
});
