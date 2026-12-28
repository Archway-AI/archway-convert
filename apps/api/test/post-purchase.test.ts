import {
  consumeOrderCreated,
  createConvertCustomerRedactHandler,
  parseOrderWebhook,
  Secret,
} from "@archwayai/convert-host";
import { createHmac, randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import { POST_PURCHASE_MAX_DEPTH } from "@archwayai/convert-post-purchase";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mapShopifyPostPurchaseInput } from "../../../extensions/shopify-post-purchase/src/shopify-runtime.ts";
import { createHarness, readSigned, SUBJECT_KEY, V, P, type Harness } from "./support/harness.ts";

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

const SHOP = "post-purchase.myshopify.com";

function shopifyJwt(
  nowMs: number,
  ref: string = referenceId,
  claims: Record<string, unknown> = {},
): string {
  const input = [
    { alg: "HS256" },
    {
      iss: "shopify",
      sub: ref,
      jti: randomUUID(),
      iat: Math.floor(nowMs / 1000),
      input_data: { initialPurchase: { referenceId: ref }, shop: { domain: SHOP } },
      ...claims,
    },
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
        `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
         values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')`,
        [tenantId, SHOP],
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
  });
  afterAll(async () => {
    await h.db.drop();
  });

  async function show(ref: string = purchase.referenceId) {
    const result = await h.signedPost(path, { tenantId, ...purchase, referenceId: ref, context });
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
    const offer = await show(randomUUID());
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
      const result = await h.signedPost(path, {
        tenantId,
        ...purchase,
        referenceId: randomUUID(),
        context,
        ...patch,
      });
      expect(await result.json()).toEqual({ decision: "complete", redirectTo: "/orders/thanks" });
    }
  });
  it("rejects unsigned calls, changed terms, missing scope, invalid Shopify tokens and stale offers", async () => {
    for (const url of [path, signPath])
      expect((await h.app.request(url, { method: "POST" })).status).toBe(401);
    const ref = randomUUID();
    const offer = await show(ref);
    const request = {
      tenantId,
      ...purchase,
      referenceId: ref,
      offer,
      shopifyToken: shopifyJwt(clock, ref),
    };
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
        `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
         values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')`,
        [tenantId, SHOP],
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
          "select count(*)::int as n from convert.post_purchase_changeset_ledger where workspace_id = $1 and reference_id = $2",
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
      "update convert.tenants set status = 'uninstalled' where workspace_id = $1",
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
      await h.db.pool.query(
        "update convert.tenants set status = 'active' where workspace_id = $1",
        [tenantId],
      );
    }
  });
});

describe("post-purchase funnel state (H-5)", () => {
  let h: Harness;
  let tenantId: string;
  let clock: number;
  const branching = {
    ...funnel,
    key: "branching",
    displayOrder: 1,
    steps: [
      {
        stepKey: "first",
        heading: "One more item",
        rulesetKey: "items",
        timerSeconds: 60,
        acceptNextStepKey: "bonus",
        declineNextStepKey: "downsell",
      },
      { stepKey: "bonus", heading: "Bonus", variantId: V(5), timerSeconds: 60 },
      {
        stepKey: "downsell",
        heading: "Downsell",
        variantId: V(6),
        timerSeconds: 60,
        declineNextStepKey: "last",
      },
      { stepKey: "last", heading: "Last", variantId: V(3), timerSeconds: 60 },
    ],
  };

  beforeAll(async () => {
    clock = Date.now();
    h = await createHarness({
      shopifyApiKey,
      shopifyAppSecret: new Secret(shopifyAppSecret),
      postPurchaseSigningKey: new Secret(randomUUID()),
      now: () => new Date(clock),
    });
    tenantId = await h.provisionTenant("funnel-state", false);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
         values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')`,
        [tenantId, SHOP],
      );
      await client.query(
        `insert into convert.rulesets (workspace_id,key,name,definition_json) values ($1,$2,$3,$4)`,
        [tenantId, ruleset.id, ruleset.name, ruleset],
      );
      for (const block of [funnel, branching])
        await client.query(
          `insert into convert.blocks (workspace_id,key,surface,slot,block_type,config_json,display_order)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [
            tenantId,
            block.key,
            block.surface,
            block.slot,
            block.blockType,
            block,
            block.displayOrder,
          ],
        );
    });
  });
  afterAll(async () => {
    await h.db.drop();
  });

  type Decision = {
    decision: "show" | "complete";
    offer?: Record<string, unknown> & { stepKey: string; variantId: string };
    timerSeconds?: number;
  };
  async function step(ref: string, patch: Record<string, unknown> = {}): Promise<Decision> {
    const result = await h.signedPost(path, {
      tenantId,
      referenceId: ref,
      funnelKey: "branching",
      context,
      ...patch,
    });
    expect(result.status).toBe(200);
    return JSON.parse(await readSigned(result)) as Decision;
  }
  const sign = (ref: string, offer: unknown, token: string = shopifyJwt(clock, ref)) =>
    h.signedPost(signPath, {
      tenantId,
      referenceId: ref,
      funnelKey: "branching",
      offer,
      shopifyToken: token,
    });
  const state = async (ref: string) =>
    (
      await h.db.pool.query(
        `select funnel_key, current_step_key, step_history, accepted_variant_ids, signed_steps,
                floor(extract(epoch from step_started_at) * 1000)::bigint as started_ms
         from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = $2`,
        [tenantId, ref],
      )
    ).rows[0] as Record<string, unknown> | undefined;
  const complete = { decision: "complete", redirectTo: "/orders/thanks" };

  it("persists the entry step and never resets its countdown on refresh", async () => {
    const ref = randomUUID();
    expect(await step(ref)).toMatchObject({ decision: "show", timerSeconds: 60 });
    expect(await state(ref)).toEqual({
      funnel_key: "branching",
      current_step_key: "first",
      step_history: [],
      accepted_variant_ids: [],
      signed_steps: 0,
      started_ms: String(clock),
    });
    clock += 25_000;
    try {
      for (const patch of [{}, { stepKey: "first" }, { stepStartedAt: clock }])
        expect(await step(ref, patch)).toMatchObject({ decision: "show", timerSeconds: 35 });
      clock += 35_000;
      expect(await step(ref)).toEqual(complete);
    } finally {
      clock -= 60_000;
    }
  });

  it("bounds the catalog lookup with an abort signal", async () => {
    const original = h.hostPort.resolveCatalogVariants.bind(h.hostPort);
    const signals: (AbortSignal | undefined)[] = [];
    h.hostPort.resolveCatalogVariants = (input) => {
      signals.push(input.signal);
      return original(input);
    };
    try {
      expect((await step(randomUUID())).decision).toBe("show");
    } finally {
      h.hostPort.resolveCatalogVariants = original;
    }
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);
  });

  it("enters only at the funnel's first step", async () => {
    const ref = randomUUID();
    for (const patch of [
      { stepKey: "downsell" },
      { stepKey: "downsell", stepHistory: ["first"] },
      { stepKey: "bonus" },
    ])
      expect(await step(ref, patch)).toEqual(complete);
    expect(await state(ref)).toBeUndefined();
  });

  it("locks the purchase to the funnel it entered", async () => {
    const ref = randomUUID();
    expect((await step(ref)).decision).toBe("show");
    expect(await step(ref, { funnelKey: "recommend" })).toEqual(complete);
    expect(await step(ref, { funnelKey: "recommend", stepKey: "downsell" })).toEqual(complete);
    expect((await state(ref))?.["funnel_key"]).toBe("branching");
  });

  it("follows the decline branch only while the step is unsigned, and restarts its timer", async () => {
    const ref = randomUUID();
    const first = await step(ref);
    expect(first.offer?.stepKey).toBe("first");
    expect(await step(ref, { stepKey: "bonus" })).toEqual(complete);
    clock += 30_000;
    try {
      const downsell = await step(ref, { stepKey: "downsell", stepStartedAt: clock - 50_000 });
      expect(downsell).toMatchObject({
        decision: "show",
        timerSeconds: 60,
        offer: { stepKey: "downsell", variantId: V(6) },
      });
      expect(await state(ref)).toMatchObject({
        current_step_key: "downsell",
        step_history: ["first"],
        started_ms: String(clock),
      });
      expect(await step(ref, { stepKey: "first" })).toEqual(complete);
      const stale = await sign(ref, first.offer);
      expect(stale.status).toBe(409);
      expect(JSON.parse(await readSigned(stale))).toEqual({ error: "step_not_active" });
      expect(await step(ref, { stepKey: "last" })).toEqual(complete);
      expect((await state(ref))?.["current_step_key"]).toBe("downsell");
    } finally {
      clock -= 30_000;
    }
  });

  it("follows the accept branch only once the step is signed and records the accepted variant", async () => {
    const ref = randomUUID();
    const first = await step(ref);
    expect((await sign(ref, first.offer)).status).toBe(200);
    expect(await state(ref)).toMatchObject({
      current_step_key: "first",
      accepted_variant_ids: [V(4)],
      signed_steps: 1,
    });
    expect(await step(ref)).toEqual(complete);
    expect(await step(ref, { stepKey: "downsell" })).toEqual(complete);
    const bonus = await step(ref, { stepKey: "bonus" });
    expect(bonus).toMatchObject({ decision: "show", offer: { stepKey: "bonus", variantId: V(5) } });
    expect((await sign(ref, bonus.offer)).status).toBe(200);
    expect(await state(ref)).toMatchObject({
      current_step_key: "bonus",
      step_history: ["first"],
      accepted_variant_ids: [V(4), V(5)],
      signed_steps: 2,
    });
  });

  it("records the canonical order id beside the checkout reference, so customers/redact can erase both tables", async () => {
    const recorded = async (ref: string) =>
      (
        await h.db.pool.query(
          `select (select array_agg(order_id order by step_key) from convert.post_purchase_changeset_ledger
                    where workspace_id = $1 and reference_id = $2) as ledger,
                  (select array_agg(order_id) from convert.post_purchase_funnel_state
                    where workspace_id = $1 and reference_id = $2) as funnel`,
          [tenantId, ref],
        )
      ).rows[0] as { ledger: (string | null)[] | null; funnel: (string | null)[] | null };
    const purchaseOf = async (ref: string, orderId?: string) => {
      const patch = orderId === undefined ? {} : { orderId };
      const first = await step(ref, patch);
      expect(first.decision).toBe("show");
      const signed = await h.signedPost(signPath, {
        tenantId,
        referenceId: ref,
        funnelKey: "branching",
        offer: first.offer,
        shopifyToken: shopifyJwt(clock, ref),
        ...patch,
      });
      expect(signed.status).toBe(200);
    };
    // A UUID checkout reference, distinct from the order it became.
    const redacted = randomUUID();
    await purchaseOf(redacted, "123");
    expect(await recorded(redacted)).toEqual({
      ledger: ["gid://shopify/Order/123"],
      funnel: ["gid://shopify/Order/123"],
    });
    // An order id reported only after the funnel started is still recorded on the state row.
    const late = randomUUID();
    expect((await step(late)).decision).toBe("show");
    expect(await recorded(late)).toEqual({ ledger: null, funnel: [null] });
    expect((await step(late, { orderId: "gid://shopify/Order/126" })).decision).toBe("show");
    expect(await recorded(late)).toEqual({ ledger: null, funnel: ["gid://shopify/Order/126"] });
    const kept = randomUUID();
    await purchaseOf(kept, "gid://shopify/Order/124");

    const redact = createConvertCustomerRedactHandler({
      pool: h.db.pool,
      resolveTenantId: async () => tenantId,
    });
    const request = (ordersToRedact: string[]) =>
      ({
        kind: "customer_redact",
        tenant: { kind: "shop", host: "shopify", deployment: "shopify", shopId: "1" },
        webhookId: randomUUID(),
        receivedAt: new Date(),
        customerId: "9001",
        ordersToRedact,
      }) as unknown as Parameters<typeof redact>[0];
    expect(await redact(request(["123"]))).toEqual({ deletedRows: 2 });
    expect(await redact(request(["gid://shopify/Order/126"]))).toEqual({ deletedRows: 1 });
    expect(await recorded(redacted)).toEqual({ ledger: null, funnel: null });
    expect(await recorded(late)).toEqual({ ledger: null, funnel: null });
    expect(await recorded(kept)).toEqual({
      ledger: ["gid://shopify/Order/124"],
      funnel: ["gid://shopify/Order/124"],
    });
  });

  it("refuses a third signed changeset for one purchase", async () => {
    const ref = randomUUID();
    const first = await step(ref);
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
         values ($1, $2, 'legacy', 'a'), ($1, $2, 'legacy', 'b')`,
        [tenantId, ref],
      ),
    );
    const result = await sign(ref, first.offer);
    expect(result.status).toBe(409);
    expect(JSON.parse(await readSigned(result))).toEqual({ error: "max_depth_reached" });
    expect((await state(ref))?.["signed_steps"]).toBe(0);
  });

  const ledgerRows = async (ref: string): Promise<number> =>
    Number(
      (
        await h.db.pool.query(
          "select count(*)::int as n from convert.post_purchase_changeset_ledger where workspace_id = $1 and reference_id = $2",
          [tenantId, ref],
        )
      ).rows[0].n,
    );

  it("serializes concurrent first calls and transitions for one purchase", async () => {
    const ref = randomUUID();
    const entries = await Promise.all(Array.from({ length: 8 }, () => step(ref)));
    expect(entries.map((d) => d.offer?.stepKey)).toEqual(Array(8).fill("first"));
    expect(await state(ref)).toMatchObject({ current_step_key: "first", step_history: [] });

    const declines = await Promise.all(
      Array.from({ length: 8 }, () => step(ref, { stepKey: "downsell" })),
    );
    expect(declines.map((d) => d.offer?.stepKey)).toEqual(Array(8).fill("downsell"));
    expect(await state(ref)).toMatchObject({
      current_step_key: "downsell",
      step_history: ["first"],
    });

    // A third step would exceed POST_PURCHASE_MAX_DEPTH: every concurrent attempt is refused.
    const lasts = await Promise.all(
      Array.from({ length: 8 }, () => step(ref, { stepKey: "last" })),
    );
    expect(lasts).toEqual(Array(8).fill(complete));
    const final = await state(ref);
    expect(final).toMatchObject({ current_step_key: "downsell", step_history: ["first"] });
    const history = (final?.["step_history"] ?? []) as string[];
    expect(history.length + 1).toBeLessThanOrEqual(POST_PURCHASE_MAX_DEPTH);
  });

  it("never both signs a step and follows its decline branch under concurrent requests", async () => {
    const ref = randomUUID();
    const first = await step(ref);
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => sign(ref, first.offer).then((res) => res.status)),
      ...Array.from({ length: 4 }, () =>
        step(ref, { stepKey: "downsell" }).then((d) => d.offer?.stepKey ?? "complete"),
      ),
    ]);
    const signStatuses = results.slice(0, 4);
    const signedCount = signStatuses.filter((r) => r === 200).length;
    // Every losing signer is a 409: already signed, or its step is no longer the active one.
    expect(signStatuses.filter((r) => r !== 200)).toEqual(Array(4 - signedCount).fill(409));
    const after = await state(ref);
    expect(signedCount).toBeLessThanOrEqual(1);
    if (signedCount === 1) {
      expect(after).toMatchObject({ current_step_key: "first", signed_steps: 1 });
      expect(results.slice(4)).toEqual(Array(4).fill("complete"));
    } else {
      expect(after).toMatchObject({ current_step_key: "downsell", signed_steps: 0 });
      expect(await ledgerRows(ref)).toBe(0);
    }
    expect(await ledgerRows(ref)).toBe(signedCount);
  });

  it("never exceeds the ledger depth under parallel sign-changeset requests", async () => {
    const ref = randomUUID();
    const { offer } = await step(ref);
    const legacy = Array.from({ length: POST_PURCHASE_MAX_DEPTH - 1 }, (_, i) => `l${i}`);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      for (const key of legacy)
        await client.query(
          `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
           values ($1, $2, 'legacy', $3)`,
          [tenantId, ref, key],
        );
    });
    const statuses = await Promise.all(
      Array.from({ length: 8 }, () => sign(ref, offer).then((res) => res.status)),
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(7);
    expect(await ledgerRows(ref)).toBe(POST_PURCHASE_MAX_DEPTH);
  });

  it("admits exactly one of several distinct ledger entries racing for the final slot", async () => {
    const ref = randomUUID();
    const signFor = (funnelKey: string, offer: unknown) =>
      h.signedPost(signPath, {
        tenantId,
        referenceId: ref,
        funnelKey,
        offer,
        shopifyToken: shopifyJwt(clock, ref),
      });
    const clearState = () =>
      withTenantTransaction(h.db.pool, tenantId, (client) =>
        client.query(
          "delete from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = $2",
          [tenantId, ref],
        ),
      );
    // Four distinct (funnel, step) offers for one purchase, each minted while its step was active.
    const offers: { funnelKey: string; offer: Decision["offer"] }[] = [];
    for (const funnelKey of ["branching", "recommend"]) {
      offers.push({ funnelKey, offer: (await step(ref, { funnelKey })).offer });
      offers.push({
        funnelKey,
        offer: (await step(ref, { funnelKey, stepKey: "downsell" })).offer,
      });
      await clearState();
    }
    expect(offers.map(({ funnelKey, offer }) => `${funnelKey}/${offer?.stepKey}`)).toEqual([
      "branching/first",
      "branching/downsell",
      "recommend/first",
      "recommend/downsell",
    ]);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      for (let i = 0; i < POST_PURCHASE_MAX_DEPTH - 1; i++)
        await client.query(
          `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
           values ($1, $2, 'legacy', $3)`,
          [tenantId, ref, `l${i}`],
        );
    });
    const results = await Promise.all(
      offers.map(async ({ funnelKey, offer }) => {
        const res = await signFor(funnelKey, offer);
        return { status: res.status, body: JSON.parse(await readSigned(res)) as unknown };
      }),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const refused = results.filter((r) => r.status !== 200);
    expect(refused).toEqual(
      Array(offers.length - 1).fill({ status: 409, body: { error: "max_depth_reached" } }),
    );
    expect(await ledgerRows(ref)).toBe(POST_PURCHASE_MAX_DEPTH);
  });

  it("verifies HMAC body tokens strictly and binds them to the tenant's Shopify shop", async () => {
    const ref = randomUUID();
    const { offer } = await step(ref);
    for (const claims of [
      { iss: randomUUID() },
      { iss: undefined },
      { sub: randomUUID() },
      { sub: undefined },
      { jti: undefined },
      { jti: "" },
      { changes: [] },
      { input_data: { initialPurchase: { referenceId: ref } } },
      {
        input_data: {
          initialPurchase: { referenceId: ref },
          shop: { domain: "other.myshopify.com" },
        },
      },
    ]) {
      const result = await sign(ref, offer, shopifyJwt(clock, ref, claims));
      expect(result.status, JSON.stringify(claims)).toBe(401);
      expect(JSON.parse(await readSigned(result))).toEqual({ error: "invalid_shopify_token" });
    }
    await h.db.pool.query(
      "update convert.host_connections set status = 'disconnected' where workspace_id = $1",
      [tenantId],
    );
    try {
      expect((await sign(ref, offer)).status).toBe(401);
    } finally {
      await h.db.pool.query(
        "update convert.host_connections set status = 'active' where workspace_id = $1",
        [tenantId],
      );
    }
    expect((await sign(ref, offer)).status).toBe(200);
  });

  describe("against shop/redact", () => {
    const TENANT_LOCK = "hashtextextended('convert.post_purchase_tenant:' || $1::uuid::text, 0)";
    const inactive = { error: "tenant_inactive" };

    async function untilBlocked(sessions: number): Promise<void> {
      for (let waited = 0; ; waited += 10) {
        const blocked = await h.db.pool.query(
          `select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if (blocked.rowCount === sessions) return;
        if (waited > 4_000) throw new Error(`saw ${blocked.rowCount} of ${sessions} blocked`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    /** shop/redact's own sequence (`purgeShop`, packages/host) from its second lock on. */
    async function redactRest(client: pg.PoolClient) {
      await client.query(`select pg_advisory_xact_lock(${TENANT_LOCK})`, [tenantId]);
      await client.query(
        "update convert.tenants set status = 'uninstalled' where workspace_id = $1",
        [tenantId],
      );
      const ledger = await client.query(
        "delete from convert.post_purchase_changeset_ledger where workspace_id = $1",
        [tenantId],
      );
      await client.query("delete from convert.post_purchase_funnel_state where workspace_id = $1", [
        tenantId,
      ]);
      return ledger.rowCount ?? 0;
    }
    const lockTenantRow = (client: pg.PoolClient) =>
      client.query("select status from convert.tenants where workspace_id = $1 for update", [
        tenantId,
      ]);
    async function rows(ref: string): Promise<number> {
      const res = await h.db.pool.query<{ n: number }>(
        `select (select count(*) from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = $2)::int
              + (select count(*) from convert.post_purchase_changeset_ledger where workspace_id = $1 and reference_id = $2)::int as n`,
        [tenantId, ref],
      );
      return res.rows[0]!.n;
    }
    afterEach(async () => {
      await h.db.pool.query(
        "update convert.tenants set status = 'active' where workspace_id = $1",
        [tenantId],
      );
    });

    it.each(["paused", "uninstalled"])("never starts a funnel for a %s tenant", async (status) => {
      await h.db.pool.query("update convert.tenants set status = $2 where workspace_id = $1", [
        tenantId,
        status,
      ]);
      const ref = randomUUID();
      expect(await step(ref)).toEqual(complete);
      expect(await rows(ref)).toBe(0);
    });

    it("an offer and a signature that wait behind the redaction write nothing after it", async () => {
      const [entering, signing] = [randomUUID(), randomUUID()];
      const { offer } = await step(signing);
      const pending = await withTenantTransaction(h.db.pool, tenantId, async (client) => {
        await lockTenantRow(client);
        // Both calls read an active tenant first, then queue on its row.
        const calls = Promise.all([step(entering), sign(signing, offer)]);
        await untilBlocked(2);
        await redactRest(client);
        return { calls };
      });
      const [entered, signed] = await pending.calls;
      expect(entered).toEqual(complete);
      expect(signed.status).toBe(403);
      expect(JSON.parse(await readSigned(signed))).toEqual(inactive);
      expect(await rows(entering)).toBe(0);
      expect(await rows(signing)).toBe(0);
    });

    it.each(["offer", "sign-changeset"])(
      "an in-flight %s holds the tenant row and shared tenant lock before its purchase lock, so the redaction waits and erases it",
      async (route) => {
        const ref = randomUUID();
        const offer = route === "offer" ? undefined : (await step(ref)).offer;
        const holder = await h.db.pool.connect();
        let call: Promise<unknown>;
        let redaction: Promise<number>;
        try {
          await holder.query("begin");
          await holder.query(
            "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2, 0))",
            [tenantId, ref],
          );
          call = offer === undefined ? step(ref) : sign(ref, offer).then((r) => r.status);
          await untilBlocked(1);
          const shared = await h.db.pool.query(
            `select mode from pg_locks where locktype = 'advisory' and granted
               and database = (select oid from pg_database where datname = current_database())
               and ((classid::bigint << 32) | objid::bigint) = ${TENANT_LOCK}`,
            [tenantId],
          );
          expect(shared.rows).toEqual([{ mode: "ShareLock" }]);
          redaction = withTenantTransaction(h.db.pool, tenantId, async (client) => {
            await lockTenantRow(client);
            return redactRest(client);
          });
          await untilBlocked(2);
        } finally {
          await holder.query("rollback");
          holder.release();
        }
        const [answer, ledgerRows] = await Promise.all([call, redaction]);
        if (route === "offer") expect(answer).toMatchObject({ decision: "show" });
        else {
          expect(answer).toBe(200);
          expect(ledgerRows).toBeGreaterThan(0);
        }
        expect(await rows(ref)).toBe(0);
      },
    );
  });
});

describe("post-purchase rows link to their order through orders/create, for customers/redact", () => {
  let h: Harness;
  let clock: number;
  const REFERENCE = "chk_ref_uuid_123";
  const ORDER = 987654;
  const OTHER_REFERENCE = "chk_ref_uuid_456";
  const OTHER_ORDER = 987655;

  beforeAll(async () => {
    clock = Date.now();
    h = await createHarness({
      shopifyApiKey,
      shopifyAppSecret: new Secret(shopifyAppSecret),
      postPurchaseSigningKey: new Secret(randomUUID()),
      now: () => new Date(clock),
    });
  });
  afterAll(async () => {
    await h.db.drop();
  });

  async function configuredTenant(name: string, shop: string): Promise<string> {
    const tenantId = await h.provisionTenant(name, false);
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
    return tenantId;
  }

  /** The extension's own mapping of Shopify's inputData (no order id, only the checkout reference) to the API calls. */
  async function postPurchase(tenantId: string, shop: string, reference: string): Promise<void> {
    const input = mapShopifyPostPurchaseInput(
      {
        token: "input.token.sig",
        initialPurchase: {
          referenceId: reference,
          lineItems: [
            {
              product: { id: 2_000_000_001, variant: { id: 1_000_000_001 } },
              quantity: 1,
              totalPriceSet: { shopMoney: { amount: "15.00", currencyCode: "USD" } },
            },
          ],
        },
      },
      { tenantId, funnelKey: funnel.key },
    );
    expect(input).toBeDefined();
    expect(input!.orderId).toBeUndefined();
    const request = {
      tenantId,
      referenceId: input!.initialPurchase.referenceId,
      funnelKey: input!.funnelKey,
    };
    const shown = await h.signedPost(path, { ...request, context: input!.context });
    expect(shown.status).toBe(200);
    const { decision, offer } = JSON.parse(await readSigned(shown)) as {
      decision: string;
      offer: unknown;
    };
    expect(decision).toBe("show");
    const shopifyToken = shopifyJwt(clock, reference, {
      input_data: { initialPurchase: { referenceId: reference }, shop: { domain: shop } },
    });
    const signed = await h.signedPost(signPath, { ...request, offer, shopifyToken });
    expect(signed.status).toBe(200);
  }

  async function ordersCreate(tenantId: string, id: number, checkoutToken: string) {
    const order = parseOrderWebhook(
      JSON.stringify({
        id,
        checkout_token: checkoutToken,
        token: `order-token-${id}`,
        subtotal_price: "15.00",
        currency: "USD",
        created_at: "2026-12-20T10:00:00Z",
        line_items: [{ product_id: 2_000_000_001, variant_id: 1_000_000_001, quantity: 1 }],
      }),
    );
    expect(order).toMatchObject({ orderId: `gid://shopify/Order/${id}`, checkoutToken });
    const result = await consumeOrderCreated(
      { pool: h.db.pool, hostPort: h.hostPort, subjectHashKey: SUBJECT_KEY },
      tenantId,
      order,
    );
    expect(result.status).toBe("processed");
  }

  const rows = async (tenantId: string, reference: string) =>
    (
      await h.db.pool.query(
        `select (select array_agg(order_id) from convert.post_purchase_changeset_ledger
                  where workspace_id = $1 and reference_id = $2) as ledger,
                (select array_agg(order_id) from convert.post_purchase_funnel_state
                  where workspace_id = $1 and reference_id = $2) as funnel`,
        [tenantId, reference],
      )
    ).rows[0] as { ledger: (string | null)[] | null; funnel: (string | null)[] | null };

  it.each([
    ["the post-purchase funnel runs before orders/create", "post-purchase-first"],
    ["orders/create arrives before the post-purchase funnel", "webhook-first"],
  ] as const)("erases both tables on customers/redact when %s", async (_label, ordering) => {
    const shop = `${ordering}.myshopify.com`;
    const tenantId = await configuredTenant(ordering, shop);
    const linked = (id: number) => [`gid://shopify/Order/${id}`];

    if (ordering === "post-purchase-first") {
      await postPurchase(tenantId, shop, REFERENCE);
      await postPurchase(tenantId, shop, OTHER_REFERENCE);
      expect(await rows(tenantId, REFERENCE)).toEqual({ ledger: [null], funnel: [null] });
      await ordersCreate(tenantId, ORDER, REFERENCE);
      await ordersCreate(tenantId, OTHER_ORDER, OTHER_REFERENCE);
    } else {
      await ordersCreate(tenantId, ORDER, REFERENCE);
      await ordersCreate(tenantId, OTHER_ORDER, OTHER_REFERENCE);
      await postPurchase(tenantId, shop, REFERENCE);
      await postPurchase(tenantId, shop, OTHER_REFERENCE);
    }
    expect(await rows(tenantId, REFERENCE)).toEqual({
      ledger: linked(ORDER),
      funnel: linked(ORDER),
    });
    expect(await rows(tenantId, OTHER_REFERENCE)).toEqual({
      ledger: linked(OTHER_ORDER),
      funnel: linked(OTHER_ORDER),
    });

    const redact = createConvertCustomerRedactHandler({
      pool: h.db.pool,
      resolveTenantId: async () => tenantId,
    });
    await redact({
      kind: "customer_redact",
      tenant: { kind: "shop", host: "shopify", deployment: "shopify", shopId: "1" },
      webhookId: randomUUID(),
      receivedAt: new Date(),
      customerId: "9001",
      ordersToRedact: [String(ORDER)],
    } as unknown as Parameters<typeof redact>[0]);

    expect(await rows(tenantId, REFERENCE)).toEqual({ ledger: null, funnel: null });
    expect(await rows(tenantId, OTHER_REFERENCE)).toEqual({
      ledger: linked(OTHER_ORDER),
      funnel: linked(OTHER_ORDER),
    });
  });

  it("erases rows a receipt names by checkout token even when they were never linked", async () => {
    const shop = "unlinked.myshopify.com";
    const tenantId = await configuredTenant("unlinked", shop);
    await ordersCreate(tenantId, ORDER, REFERENCE);
    // A row written before 0015 linked anything: the receipt's checkout token still names it.
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        `insert into convert.post_purchase_funnel_state
           (workspace_id, reference_id, funnel_key, current_step_key, step_started_at)
         values ($1, $2, 'recommend', 'first', now())`,
        [tenantId, REFERENCE],
      ),
    );
    expect(await rows(tenantId, REFERENCE)).toEqual({ ledger: null, funnel: [null] });
    const redact = createConvertCustomerRedactHandler({
      pool: h.db.pool,
      resolveTenantId: async () => tenantId,
    });
    await redact({
      kind: "customer_redact",
      tenant: { kind: "shop", host: "shopify", deployment: "shopify", shopId: "1" },
      webhookId: randomUUID(),
      receivedAt: new Date(),
      customerId: "9001",
      ordersToRedact: [`gid://shopify/Order/${ORDER}`],
    } as unknown as Parameters<typeof redact>[0]);
    expect(await rows(tenantId, REFERENCE)).toEqual({ ledger: null, funnel: null });
  });
});
