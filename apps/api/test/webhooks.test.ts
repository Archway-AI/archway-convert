import { applyProfile } from "@archwayai/convert-config";
import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import { Secret, type WebhookReceiver } from "@archwayai/convert-host";
import { assignExperimentBucket } from "@archwayai/convert-rules-engine";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CLIENT_ID_HEADER,
  MAX_WEBHOOK_BODY_BYTES,
  ORG_ID_HEADER,
  SHOPIFY_HMAC_HEADER,
  SHOPIFY_SHOP_DOMAIN_HEADER,
  SHOPIFY_TOPIC_HEADER,
  SHOPIFY_WEBHOOK_ID_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  createApp,
  serveApi,
  signPayload,
  signShopifyWebhook,
  type RunningServer,
} from "../src/index.ts";
import {
  ADMIN_TOKEN,
  adminSessions,
  createHarness,
  nowSeconds,
  P,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  V,
  type Harness,
} from "./support/harness.ts";

const EXPERIMENT = "exp_thank_you_closed_loop_v1";
const THANK_YOU = "thank_you_after_details";
const SHOP_ALPHA = "shop-alpha.myshopify.com";
const SHOP_BETA = "shop-beta.myshopify.com";
const SHOP_COMMERCE_AUTH = "shop-commerce-auth.myshopify.com";
const SHOP_SHOPIFY = "shop-gamma.myshopify.com";
const SHOP_MISSING = "shop-missing.myshopify.com";
const MISSING_TENANT_ID = "00000000-0000-4000-8000-000000009999";
const SECRET_ALPHA = new Secret("commerce-webhook-secret-alpha-0123456789");
const SECRET_BETA = new Secret("commerce-webhook-secret-beta-0123456789");
const SHOPIFY_SECRET = new Secret("shopify-shared-app-secret-0123456789");

function bucketOf(tenantId: string, cartToken: string): string {
  const res = assignExperimentBucket({
    tenantSecret: SUBJECT_KEY.reveal(),
    tenantId,
    subjectToken: cartToken,
    experiment: {
      experimentId: EXPERIMENT,
      status: "running",
      variants: [
        { variantKey: "control", weight: 50, isHoldout: true },
        { variantKey: "treatment", weight: 50, isHoldout: false },
      ],
    },
  });
  if (!res.assigned) throw new Error("expected assigned bucket");
  return res.variantKey;
}

function findCarts(tenantId: string, variantKey: string, count: number, prefix: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < 2000 && found.length < count; i++) {
    const token = `${prefix}_${variantKey}_${i}`;
    if (bucketOf(tenantId, token) === variantKey) found.push(token);
  }
  if (found.length < count) throw new Error(`no ${count} carts land in ${variantKey}`);
  return found;
}

function orderPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 90001,
    admin_graphql_api_id: "gid://shopify/Order/90001",
    cart_token: "cart_default",
    subtotal_price: "64.50",
    currency: "USD",
    created_at: new Date().toISOString(),
    line_items: [
      { product_id: 2_000_000_001, variant_id: 1_000_000_001, quantity: 1 },
      { product_id: 2_000_000_004, variant_id: 1_000_000_004, quantity: 1 },
    ],
    note_attributes: [],
    ...overrides,
  };
}

describe("POST /v1/webhooks/commerce & /v1/webhooks/shopify (HTTP + PG18 FORCE RLS)", () => {
  let h: Harness;
  let tenantA: string;
  let tenantB: string;
  let tenantCommerceAuth: string;
  let tenantShopify: string;
  let app: ReturnType<typeof createApp>;
  let server: RunningServer;
  let baseUrl: string;

  beforeAll(async () => {
    h = await createHarness();
    const commerceTenant = async (name: string) =>
      (
        await provisionTenant(h.db.pool, {
          tenantKey: `shop:commerce:commerce.example.com:${name}`,
          host: "commerce",
          deployment: "commerce.example.com",
        })
      ).tenantId;
    tenantA = await commerceTenant("webhooks-alpha");
    tenantB = await commerceTenant("webhooks-beta");
    tenantCommerceAuth = await commerceTenant("webhooks-commerce-auth");
    tenantShopify = await h.provisionTenant("webhooks-shopify", false);

    const configs = [
      { tenantId: tenantA, adapter: "commerce" as const, shopId: "101", shopDomain: SHOP_ALPHA },
      { tenantId: tenantB, adapter: "commerce" as const, shopId: "102", shopDomain: SHOP_BETA },
      {
        tenantId: tenantCommerceAuth,
        adapter: "commerce" as const,
        shopId: "103",
        shopDomain: SHOP_COMMERCE_AUTH,
      },
      {
        tenantId: tenantShopify,
        adapter: "shopify" as const,
        shopId: "104",
        shopDomain: SHOP_SHOPIFY,
      },
    ];

    for (const cfg of configs) {
      await applyProfile(
        h.db.pool,
        cfg.tenantId,
        {
          schemaVersion: "1.0.0",
          host: {
            adapter: cfg.adapter,
            deployment: cfg.adapter === "shopify" ? "shopify" : "commerce.example.com",
            shopId: cfg.shopId,
            shopDomain: cfg.shopDomain,
            apiVersion: "2026-10",
            scopes: ["read_orders", "read_customers", "read_products"],
            secretSlotRef: "doppler:convert/test:TOKEN",
            webhookSecretSlotRef: "doppler:convert/test:WEBHOOK_SECRET",
            checkoutBlockProviderId: "archway_convert",
          },
          rulesets: [
            {
              id: "rs_thank_you",
              name: "Thank-you static offer",
              version: 1,
              enabled: true,
              maxResults: 2,
              rules: [],
              fallbackAction: {
                type: "static_variants",
                variantIds: [V(4)],
                excludeInCart: true,
              },
            },
          ],
          blocks: [
            {
              key: "blk_control",
              surface: "thank_you",
              slot: THANK_YOU,
              blockType: "control_holdout",
              displayOrder: 1,
              enabled: true,
              experimentKey: EXPERIMENT,
            },
            {
              key: "blk_treatment",
              surface: "thank_you",
              slot: THANK_YOU,
              blockType: "upsell_offer",
              rulesetKey: "rs_thank_you",
              heading: "Complete the set",
              ctaLabel: "Add to order",
              maxItems: 1,
              displayOrder: 1,
              enabled: true,
              experimentKey: EXPERIMENT,
            },
          ],
          experiments: [
            {
              key: EXPERIMENT,
              name: "Thank-You Closed-Loop Attribution Split",
              surface: "thank_you",
              slot: THANK_YOU,
              status: "running",
              variants: [
                { variantKey: "control", weight: 50, isHoldout: true, blockKey: "blk_control" },
                {
                  variantKey: "treatment",
                  weight: 50,
                  isHoldout: false,
                  blockKey: "blk_treatment",
                },
              ],
            },
          ],
          landingPages: [],
          surveys: [],
        },
        { actor: "test", force: true },
      );
    }

    app = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      providerSecret: PROVIDER_SECRET,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      resolveCommerceTenant: ({ clientId, orgId }) => {
        if (clientId === "client-alpha" && orgId === tenantA) {
          return { tenantId: tenantA, secret: SECRET_ALPHA };
        }
        if (clientId === "client-beta" && orgId === tenantB) {
          return { tenantId: tenantB, secret: SECRET_BETA };
        }
        if (clientId === "client-commerce-auth" && orgId === tenantCommerceAuth) {
          return { tenantId: tenantCommerceAuth, secret: SECRET_ALPHA };
        }
        return null;
      },
      webhooks: {
        // Deliberately map both hosts for shops in tests so handler-level host enforcement is verified.
        resolveCommerceWebhookTenant: ({ shopDomain }) => {
          if (shopDomain === SHOP_ALPHA) {
            return { tenantId: tenantA, secret: SECRET_ALPHA, proof: "signature" };
          }
          if (shopDomain === SHOP_BETA) {
            return { tenantId: tenantB, secret: SECRET_BETA, proof: "signature" };
          }
          if (shopDomain === SHOP_COMMERCE_AUTH) {
            return { tenantId: tenantCommerceAuth, secret: SECRET_ALPHA, proof: "signature" };
          }
          if (shopDomain === SHOP_SHOPIFY) {
            return { tenantId: tenantShopify, secret: SECRET_ALPHA, proof: "signature" };
          }
          if (shopDomain === SHOP_MISSING) {
            return { tenantId: MISSING_TENANT_ID, secret: SECRET_ALPHA, proof: "signature" };
          }
          return null;
        },
        resolveShopifyWebhookTenant: ({ shopDomain }) => {
          if (shopDomain === SHOP_SHOPIFY) {
            // Even if a caller passes proof: "signature", Shopify must enforce header_only.
            return { tenantId: tenantShopify, secret: SHOPIFY_SECRET, proof: "signature" };
          }
          if (shopDomain === SHOP_COMMERCE_AUTH) {
            return { tenantId: tenantCommerceAuth, secret: SHOPIFY_SECRET, proof: "header_only" };
          }
          return null;
        },
      },
    });
    server = await serveApi(app, { port: 0, hostname: "127.0.0.1" });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server?.close();
    await h?.db.drop();
  });

  it("closes the loop from commerce-render -> POST /v1/webhooks/commerce -> /v1/analytics/overview, deduplicates retries, and counts two distinct orders", async () => {
    const [treatmentCart1, treatmentCart2] = findCarts(tenantA, "treatment", 2, "pub_closed_loop");
    const [controlCart] = findCarts(tenantA, "control", 1, "pub_closed_loop");

    // 1. Render Commerce checkout block for two treatment carts + one control cart.
    for (const [cartToken, expectedType] of [
      [treatmentCart1!, "upsell_offer"],
      [treatmentCart2!, "upsell_offer"],
      [controlCart!, "control_holdout"],
    ] as const) {
      const renderBody = JSON.stringify({
        orgId: tenantA,
        clientId: "client-alpha",
        slot: THANK_YOU,
        cartToken,
        cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
        subtotal: "32.00",
        countryCode: "US",
        currencyCode: "USD",
      });
      const ts = nowSeconds();
      const renderRes = await fetch(`${baseUrl}/v1/checkout-blocks/commerce-render`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CLIENT_ID_HEADER]: "client-alpha",
          [ORG_ID_HEADER]: tenantA,
          [TIMESTAMP_HEADER]: ts,
          [SIGNATURE_HEADER]: signPayload(SECRET_ALPHA, renderBody, ts),
        },
        body: renderBody,
      });
      expect(renderRes.status).toBe(200);
      expect(((await renderRes.json()) as { type: string }).type).toBe(expectedType);
    }

    // 2. Deliver signed Commerce orders/create webhook matching the first treatment cart token.
    const rawWebhook = JSON.stringify(
      orderPayload({
        id: 91001,
        admin_graphql_api_id: "gid://shopify/Order/91001",
        cart_token: treatmentCart1!,
        subtotal_price: "64.50",
      }),
    );
    const webhookHeaders = {
      "content-type": "application/json",
      [SHOPIFY_TOPIC_HEADER]: "orders/create",
      [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_ALPHA,
      [SHOPIFY_WEBHOOK_ID_HEADER]: "wh-delivery-91001",
      [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, rawWebhook),
    };

    const first = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: webhookHeaders,
      body: rawWebhook,
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.json()).toEqual({
      outcome: "processed",
      edgesUpdated: 2,
      attributed: 1,
      rejectedClaims: 0,
    });

    // 3. Replaying the same order (both exact GID and bare numeric ID) is a clean duplicate no-op.
    const replay = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: webhookHeaders,
      body: rawWebhook,
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ outcome: "duplicate" });

    const numericOnlyOrder1 = orderPayload({
      id: 91001,
      cart_token: treatmentCart1!,
      subtotal_price: "64.50",
    });
    delete numericOnlyOrder1["admin_graphql_api_id"];
    const rawNumeric1 = JSON.stringify(numericOnlyOrder1);
    const numericReplay = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_ALPHA,
        [SHOPIFY_WEBHOOK_ID_HEADER]: "wh-delivery-91001-numeric",
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, rawNumeric1),
      },
      body: rawNumeric1,
    });
    expect(numericReplay.status).toBe(200);
    expect(await numericReplay.json()).toEqual({ outcome: "duplicate" });

    // 4. Control: a distinct second order on treatmentCart2 must also count.
    const rawOrder2 = JSON.stringify(
      orderPayload({
        id: 91002,
        admin_graphql_api_id: "gid://shopify/Order/91002",
        cart_token: treatmentCart2!,
        subtotal_price: "38.00",
      }),
    );
    const second = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_ALPHA,
        [SHOPIFY_WEBHOOK_ID_HEADER]: "wh-delivery-91002",
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, rawOrder2),
      },
      body: rawOrder2,
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      outcome: "processed",
      edgesUpdated: 2,
      attributed: 1,
      rejectedClaims: 0,
    });

    // 5. Live analytics overview + rollup reflect both distinct orders and zero double-counting.
    const overviewRes = await fetch(
      `${baseUrl}/v1/analytics/overview?tenantId=${tenantA}&days=30`,
      { headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` } },
    );
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      incrementalRevenueCents: number;
      experiments: {
        experimentKey: string;
        controlExposures: number;
        controlConversions: number;
        treatmentExposures: number;
        treatmentConversions: number;
      }[];
    };
    const exp = overview.experiments.find((e) => e.experimentKey === EXPERIMENT);
    expect(exp).toBeDefined();
    expect(exp?.controlExposures).toBe(1);
    expect(exp?.controlConversions).toBe(0);
    expect(exp?.treatmentExposures).toBe(2);
    expect(exp?.treatmentConversions).toBe(2);
    expect(overview.incrementalRevenueCents).toBe(10250);

    // 6. Co-purchase graph updated for tenantA only; tenantB stays completely isolated.
    const edgesA = await withTenantTransaction(h.db.pool, tenantA, (c) =>
      c.query<{ count: string }>("select count(*)::text as count from convert.copurchase_edges"),
    );
    const edgesB = await withTenantTransaction(h.db.pool, tenantB, (c) =>
      c.query<{ count: string }>("select count(*)::text as count from convert.copurchase_edges"),
    );
    expect(Number(edgesA.rows[0]?.count)).toBe(2);
    expect(Number(edgesB.rows[0]?.count)).toBe(0);

    const overviewB = await fetch(`${baseUrl}/v1/analytics/overview?tenantId=${tenantB}&days=30`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` },
    });
    expect(overviewB.status).toBe(200);
    const bodyB = (await overviewB.json()) as {
      experiments: { treatmentConversions: number }[];
    };
    expect(bodyB.experiments[0]?.treatmentConversions).toBe(0);
  });

  it("enforces the workspace authoritative host (ignores wrong-host orders without locking out authoritative feed) and handles missing tenants", async () => {
    const [treatCart] = findCarts(tenantCommerceAuth, "treatment", 1, "auth_host");
    const [ctrlCart] = findCarts(tenantCommerceAuth, "control", 1, "auth_host");

    for (const cartToken of [treatCart!, ctrlCart!]) {
      const renderBody = JSON.stringify({
        orgId: tenantCommerceAuth,
        clientId: "client-commerce-auth",
        slot: THANK_YOU,
        cartToken,
        cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
        subtotal: "25.00",
        countryCode: "US",
        currencyCode: "USD",
      });
      const ts = nowSeconds();
      const res = await fetch(`${baseUrl}/v1/checkout-blocks/commerce-render`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CLIENT_ID_HEADER]: "client-commerce-auth",
          [ORG_ID_HEADER]: tenantCommerceAuth,
          [TIMESTAMP_HEADER]: ts,
          [SIGNATURE_HEADER]: signPayload(SECRET_ALPHA, renderBody, ts),
        },
        body: renderBody,
      });
      expect(res.status).toBe(200);
    }

    // 1. Non-authoritative Shopify delivery arrives first on commerce-configured tenant with $10.00.
    //    Set ownership check to "unavailable" to prove wrong-host exits before outbound Admin API I/O.
    const wrongHostRaw = JSON.stringify(
      orderPayload({
        id: 94001,
        admin_graphql_api_id: "gid://shopify/Order/94001",
        cart_token: treatCart!,
        subtotal_price: "10.00",
      }),
    );
    h.hostPort.setOrderOwnership("unavailable");
    try {
      const ignored = await fetch(`${baseUrl}/v1/webhooks/shopify`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [SHOPIFY_TOPIC_HEADER]: "orders/create",
          [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_COMMERCE_AUTH,
          [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SHOPIFY_SECRET, wrongHostRaw),
        },
        body: wrongHostRaw,
      });
      expect(ignored.status).toBe(200);
      expect(await ignored.json()).toEqual({ outcome: "ignored_wrong_host" });
    } finally {
      h.hostPort.setOrderOwnership(undefined);
    }

    // 2. Authoritative Commerce delivery arrives second with $55.00 and succeeds cleanly.
    const authRaw = JSON.stringify(
      orderPayload({
        id: 94001,
        admin_graphql_api_id: "gid://shopify/Order/94001",
        cart_token: treatCart!,
        subtotal_price: "55.00",
      }),
    );
    const authRes = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_COMMERCE_AUTH,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, authRaw),
      },
      body: authRaw,
    });
    expect(authRes.status).toBe(200);
    expect(await authRes.json()).toEqual({
      outcome: "processed",
      edgesUpdated: 2,
      attributed: 1,
      rejectedClaims: 0,
    });

    const overviewRes = await fetch(
      `${baseUrl}/v1/analytics/overview?tenantId=${tenantCommerceAuth}&days=30`,
      { headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` } },
    );
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      incrementalRevenueCents: number;
      experiments: { treatmentConversions: number }[];
    };
    expect(overview.experiments[0]?.treatmentConversions).toBe(1);
    expect(overview.incrementalRevenueCents).toBe(5500);

    // 3. Mirror check: non-authoritative Commerce delivery on shopify-configured tenant is ignored.
    const shopifyOnlyRaw = JSON.stringify(
      orderPayload({ id: 94501, admin_graphql_api_id: "gid://shopify/Order/94501" }),
    );
    const wrongCommerce = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_SHOPIFY,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, shopifyOnlyRaw),
      },
      body: shopifyOnlyRaw,
    });
    expect(wrongCommerce.status).toBe(200);
    expect(await wrongCommerce.json()).toEqual({ outcome: "ignored_wrong_host" });

    // 4. Signed delivery for a valid UUID with no tenant row answers 200 unknown_tenant (no 500 FK error).
    const missingRes = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_MISSING,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, shopifyOnlyRaw),
      },
      body: shopifyOnlyRaw,
    });
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toEqual({ outcome: "unknown_tenant" });
  });

  it("enforces fail-closed auth, header validation, body limit, unhandled topics, and malformed bodies", async () => {
    // Unconfigured app returns 404 for both webhook routes.
    const bareApp = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      providerSecret: PROVIDER_SECRET,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
    });
    expect(
      (await bareApp.request("/v1/webhooks/commerce", { method: "POST", body: "{}" })).status,
    ).toBe(404);
    expect(
      (await bareApp.request("/v1/webhooks/shopify", { method: "POST", body: "{}" })).status,
    ).toBe(404);

    const raw = JSON.stringify(
      orderPayload({ id: 92001, admin_graphql_api_id: "gid://shopify/Order/92001" }),
    );

    // Missing required headers -> 400.
    const missing = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: { "content-type": "application/json", [SHOPIFY_TOPIC_HEADER]: "orders/create" },
      body: raw,
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ outcome: "missing_headers" });

    // Tampered HMAC -> 401.
    const badHmac = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_ALPHA,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_BETA, raw),
      },
      body: raw,
    });
    expect(badHmac.status).toBe(401);
    expect(await badHmac.json()).toEqual({ outcome: "invalid_signature" });

    // Unknown shop -> 401 (no shop-existence oracle).
    const unknownShop = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: "unknown-shop.myshopify.com",
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, raw),
      },
      body: raw,
    });
    expect(unknownShop.status).toBe(401);

    // Invalid UTF-8 bytes with valid HMAC -> 400 malformed.
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    const badUtf8 = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_ALPHA,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, invalidUtf8),
      },
      body: invalidUtf8,
    });
    expect(badUtf8.status).toBe(400);
    expect(await badUtf8.json()).toEqual({ outcome: "malformed" });

    // Unhandled topic -> 200 ack (no retry storm or subscription deletion).
    const otherTopic = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/paid",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_ALPHA,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, raw),
      },
      body: raw,
    });
    expect(otherTopic.status).toBe(200);
    expect(await otherTopic.json()).toEqual({ outcome: "unhandled_topic" });

    // Signed malformed orders/create body -> 200 ignored_malformed (retry cannot fix malformed JSON).
    const badJson = '{"subtotal_price":"not-a-money-value"}';
    const malformedOrder = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_ALPHA,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, badJson),
      },
      body: badJson,
    });
    expect(malformedOrder.status).toBe(200);
    expect(await malformedOrder.json()).toEqual({ outcome: "ignored_malformed" });

    // Oversized body > 1 MiB -> 413 (via app.request to avoid HTTP/1.1 early-413 TCP write EPIPE race).
    const huge = "x".repeat(MAX_WEBHOOK_BODY_BYTES + 16);
    const tooLarge = await app.request("/v1/webhooks/commerce", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_ALPHA,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_ALPHA, huge),
      },
      body: huge,
    });
    expect(tooLarge.status).toBe(413);
  });

  it("requires a host connection even when the standalone resolver recognizes the tenant", async () => {
    const tenantId = await h.provisionTenant("webhooks-no-connection", false);
    const standalone = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      providerSecret: PROVIDER_SECRET,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      webhooks: { resolveShopifyWebhookTenant: () => ({ tenantId, secret: SHOPIFY_SECRET }) },
    });
    const body = JSON.stringify(orderPayload());
    const response = await standalone.request("/v1/webhooks/shopify", {
      method: "POST",
      headers: {
        [SHOPIFY_TOPIC_HEADER]: "orders/create",
        [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_SHOPIFY,
        [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SHOPIFY_SECRET, body),
      },
      body,
    });
    expect(await response.json()).toEqual({ outcome: "ignored_wrong_host" });
  });

  it.each(["tenant", "connection"] as const)(
    "rejects the receipt when the %s disconnects during the ownership check",
    async (target) => {
      const table = target === "tenant" ? "tenants" : "host_connections";
      const setStatus = (status: string) =>
        withTenantTransaction(h.db.pool, tenantShopify, (client) =>
          client.query(`update convert.${table} set status = $1 where workspace_id = $2`, [
            status,
            tenantShopify,
          ]),
        );
      const ownership = vi
        .spyOn(h.hostPort, "confirmOrderOwnership")
        .mockImplementationOnce(async () => {
          await setStatus(target === "tenant" ? "uninstalled" : "disconnected");
          return "confirmed";
        });
      const id = target === "tenant" ? 93101 : 93102;
      const orderId = `gid://shopify/Order/${id}`;
      const body = JSON.stringify(orderPayload({ id, admin_graphql_api_id: orderId }));
      try {
        const response = await fetch(`${baseUrl}/v1/webhooks/shopify`, {
          method: "POST",
          headers: {
            [SHOPIFY_TOPIC_HEADER]: "orders/create",
            [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_SHOPIFY,
            [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SHOPIFY_SECRET, body),
          },
          body,
        });
        expect(ownership).toHaveBeenCalledOnce();
        const receipts = await withTenantTransaction(h.db.pool, tenantShopify, (client) =>
          client.query("select 1 from convert.order_receipts where order_id = $1", [orderId]),
        );
        expect(receipts.rowCount).toBe(0);
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ outcome: "handler_failed" });
      } finally {
        ownership.mockRestore();
        await setStatus("active");
      }
    },
  );

  it("accepts and deduplicates gid://archway/Order/<uuid> orders with zero shopify GIDs in order_receipts", async () => {
    const archwayOrderId = "gid://archway/Order/0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d";
    const raw = JSON.stringify(
      orderPayload({ id: undefined, admin_graphql_api_id: archwayOrderId, cart_token: "cart_awn" }),
    );
    const headers = {
      "content-type": "application/json",
      [SHOPIFY_TOPIC_HEADER]: "orders/create",
      [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_BETA,
      [SHOPIFY_WEBHOOK_ID_HEADER]: "wh-delivery-archway-uuid",
      [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SECRET_BETA, raw),
    };
    const first = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers,
      body: raw,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ outcome: "processed" });
    const replay = await fetch(`${baseUrl}/v1/webhooks/commerce`, {
      method: "POST",
      headers,
      body: raw,
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ outcome: "duplicate" });

    const receipts = await withTenantTransaction(h.db.pool, tenantB, (c) =>
      c.query<{ order_id: string; lines: string }>(
        "select order_id, lines_json::text as lines from convert.order_receipts where order_id like 'gid://archway/Order/%'",
      ),
    );
    expect(receipts.rows).toHaveLength(1);
    expect(receipts.rows[0]!.order_id).toBe(archwayOrderId);
    expect(receipts.rows[0]!.lines).toContain("gid://archway/ProductVariant/");
    expect(receipts.rows[0]!.lines).not.toContain("shopify");
    const shopifyRows = await withTenantTransaction(h.db.pool, tenantB, (c) =>
      c.query(
        "select 1 from convert.order_receipts where order_id like '%shopify%' or lines_json::text like '%shopify%'",
      ),
    );
    expect(shopifyRows.rowCount).toBe(0);
  });

  it("always enforces hostPort.confirmOrderOwnership on /v1/webhooks/shopify (drops foreign, retries unavailable)", async () => {
    const rawForeign = JSON.stringify(
      orderPayload({ id: 93001, admin_graphql_api_id: "gid://shopify/Order/93001" }),
    );
    h.hostPort.setOrderOwnership("not_found");
    try {
      const dropped = await fetch(`${baseUrl}/v1/webhooks/shopify`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [SHOPIFY_TOPIC_HEADER]: "orders/create",
          [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_SHOPIFY,
          [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SHOPIFY_SECRET, rawForeign),
        },
        body: rawForeign,
      });
      expect(dropped.status).toBe(200);
      expect(await dropped.json()).toEqual({ outcome: "ignored_foreign_order" });
    } finally {
      h.hostPort.setOrderOwnership(undefined);
    }

    const rawRetry = JSON.stringify(
      orderPayload({ id: 93002, admin_graphql_api_id: "gid://shopify/Order/93002" }),
    );
    const retryHeaders = {
      "content-type": "application/json",
      [SHOPIFY_TOPIC_HEADER]: "orders/create",
      [SHOPIFY_SHOP_DOMAIN_HEADER]: SHOP_SHOPIFY,
      [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(SHOPIFY_SECRET, rawRetry),
    };

    h.hostPort.setOrderOwnership("unavailable");
    try {
      const transient = await fetch(`${baseUrl}/v1/webhooks/shopify`, {
        method: "POST",
        headers: retryHeaders,
        body: rawRetry,
      });
      expect(transient.status).toBe(500);
      expect(await transient.json()).toEqual({ outcome: "handler_failed" });
    } finally {
      h.hostPort.setOrderOwnership(undefined);
    }

    const retried = await fetch(`${baseUrl}/v1/webhooks/shopify`, {
      method: "POST",
      headers: retryHeaders,
      body: rawRetry,
    });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ outcome: "processed" });

    const receipts = await withTenantTransaction(h.db.pool, tenantShopify, (c) =>
      c.query<{ order_id: string }>(
        "select order_id from convert.order_receipts where order_id in ('gid://shopify/Order/93001', 'gid://shopify/Order/93002') order by order_id",
      ),
    );
    expect(receipts.rows.map((r) => r.order_id)).toEqual(["gid://shopify/Order/93002"]);
  });

  it("delegates directly to injected @archwayai/host-kit WebhookReceiver instances and refuses conflicting config", async () => {
    const received: { body: string; topic: string | null }[] = [];
    const fakeReceiver: WebhookReceiver = {
      async receive({ rawBody, headers }) {
        const text = typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody);
        const hMap = new Headers(headers);
        received.push({ body: text, topic: hMap.get(SHOPIFY_TOPIC_HEADER) });
        return { status: 200, outcome: "processed" };
      },
    };

    expect(() =>
      createApp({
        pool: h.db.pool,
        hostPort: h.hostPort,
        providerSecret: PROVIDER_SECRET,
        subjectHashKey: SUBJECT_KEY,
        resolveAdminSession: adminSessions,
        webhooks: {
          commerceReceiver: fakeReceiver,
          resolveCommerceWebhookTenant: () => null,
        },
      }),
    ).toThrow(/not both/i);

    const receiverApp = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      providerSecret: PROVIDER_SECRET,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      webhooks: {
        commerceReceiver: fakeReceiver,
        shopifyReceiver: fakeReceiver,
      },
    });
    const res = await receiverApp.request("/v1/webhooks/commerce", {
      method: "POST",
      headers: { [SHOPIFY_TOPIC_HEADER]: "orders/create" },
      body: '{"id":1}',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "processed" });
    expect(received).toEqual([{ body: '{"id":1}', topic: "orders/create" }]);
  });
});
