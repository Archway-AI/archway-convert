import { createHmac, randomUUID } from "node:crypto";
import {
  provisionTenant,
  resolveActiveShopifyTenant,
  withTenantTransaction,
} from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createApp,
  MAX_SIGNED_BODY_BYTES,
  parseShopDomainClaim,
  SHOPIFY_EXTENSION_ORIGIN,
  ShopifySessionTokenError,
  verifyShopifyCheckoutSessionToken,
} from "../src/index.ts";
import {
  adminSessions,
  createHarness,
  P,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  V,
  type Harness,
} from "./support/harness.ts";

const API_KEY = "shopify-api-key-" + randomUUID();
const APP_SECRET = "shopify-app-secret-" + randomUUID();
const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";
const SHOP_C = "shop-c.myshopify.com";
const SHOP_D = "shop-d.myshopify.com";
const SURVEY = "srv_post_purchase_attribution";
const CHECKOUT_SLOT = "after_order_summary";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function jwt(header: unknown, claims: unknown, secret = APP_SECRET): string {
  const input = b64(header) + "." + b64(claims);
  return input + "." + createHmac("sha256", secret).update(input).digest("base64url");
}

function sessionClaims(nowMs: number, overrides: Record<string, unknown> = {}) {
  const iat = Math.floor(nowMs / 1000) - 5;
  return {
    iss: `https://${SHOP_A}/admin`,
    dest: SHOP_A,
    aud: API_KEY,
    sub: "gid://shopify/Customer/1",
    exp: iat + 300,
    nbf: iat,
    iat,
    jti: randomUUID(),
    sid: "session",
    ...overrides,
  };
}

const sessionToken = (nowMs: number, overrides: Record<string, unknown> = {}, secret?: string) =>
  jwt({ alg: "HS256", typ: "JWT" }, sessionClaims(nowMs, overrides), secret);

/**
 * The claim set Shopify documents for checkout UI and customer account extension session tokens: `dest`, `aud`,
 * `exp`, `nbf`, `iat`, `jti` and an optional `sub`, and no `iss`.
 */
function documentedSessionToken(nowMs: number, dest: string, withSub: boolean): string {
  const iat = Math.floor(nowMs / 1000) - 5;
  return jwt(
    { alg: "HS256", typ: "JWT" },
    {
      dest,
      aud: API_KEY,
      exp: iat + 300,
      nbf: iat,
      iat,
      jti: randomUUID(),
      ...(withSub ? { sub: "gid://shopify/Customer/1" } : {}),
    },
  );
}

function postPurchaseToken(
  nowMs: number,
  referenceId: string,
  shop = SHOP_A,
  extra: Record<string, unknown> = {},
) {
  return jwt(
    { alg: "HS256" },
    {
      iss: "shopify",
      sub: referenceId,
      jti: randomUUID(),
      iat: Math.floor(nowMs / 1000),
      input_data: {
        initialPurchase: {
          referenceId,
          totalPriceSet: { shopMoney: { amount: "15.00", currencyCode: "USD" } },
          lineItems: [
            {
              product: { id: 2_000_000_001, variant: { id: 1_000_000_001 } },
              quantity: 1,
              totalPriceSet: { shopMoney: { amount: "15.00", currencyCode: "USD" } },
            },
          ],
        },
        shop: { domain: shop },
      },
      ...extra,
    },
  );
}

const lines = [
  { lineId: "l1", productId: P(1), variantId: V(1), quantity: 1, unitPriceCents: 3000 },
];
const renderBody = (tenantId: string) => ({
  tenantId,
  slot: CHECKOUT_SLOT,
  cartToken: "cart-" + randomUUID(),
  cartLines: lines,
  subtotalCents: 3000,
  countryCode: "US",
  currencyCode: "USD",
});

const funnel = {
  key: "recommend",
  enabled: true,
  blockType: "post_purchase_funnel",
  surface: "post_purchase",
  slot: "purchase.checkout.post-purchase.render",
  displayOrder: 0,
  steps: [{ stepKey: "first", heading: "One more item", rulesetKey: "items", timerSeconds: 60 }],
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
const ppContext = { cart: { currencyCode: "USD", subtotalCents: 1500, lines: [] } };

async function expectRefused(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(await res.json()).toEqual({ error });
}

async function connect(
  h: Harness,
  tenantId: string,
  host: string,
  shop: string,
  status = "active",
) {
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
       values ($1, $2, $2, $3, '2026-10', $4)
       on conflict (workspace_id, host, deployment)
       do update set shop_domain = excluded.shop_domain, status = excluded.status`,
      [tenantId, host, shop, status],
    );
  });
}

describe("Shopify extension session-token auth", () => {
  let h: Harness;
  let clock: number;
  let tenantA: string;
  let tenantB: string;
  let disconnected: string;
  let commerce: string;

  const bearer = (
    path: string,
    body: unknown,
    token: string,
    headers: Record<string, string> = {},
  ): Promise<Response> =>
    Promise.resolve(
      h.app.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          origin: SHOPIFY_EXTENSION_ORIGIN,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );

  beforeAll(async () => {
    clock = Date.now();
    h = await createHarness({
      shopifyApiKey: API_KEY,
      shopifyAppSecret: new Secret(APP_SECRET),
      postPurchaseSigningKey: new Secret(randomUUID()),
      now: () => new Date(clock),
    });
    tenantA = await h.provisionTenant("8001", true);
    tenantB = await h.provisionTenant("8002", true);
    disconnected = await h.provisionTenant("8003", true);
    await connect(h, tenantA, "shopify", SHOP_A);
    await connect(h, tenantB, "shopify", SHOP_B);
    await connect(h, disconnected, "shopify", SHOP_C, "disconnected");
    commerce = (
      await provisionTenant(h.db.pool, {
        tenantKey: "shop:commerce:commerce.test:8004",
        host: "commerce",
        deployment: "commerce",
      })
    ).tenantId;
    await connect(h, commerce, "commerce", SHOP_D);
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      await client.query(
        `insert into convert.rulesets (workspace_id,key,name,definition_json) values ($1,$2,$3,$4)`,
        [tenantA, ruleset.id, ruleset.name, ruleset],
      );
      await client.query(
        `insert into convert.blocks (workspace_id,key,surface,slot,block_type,config_json)
         values ($1,$2,$3,$4,$5,$6)`,
        [tenantA, funnel.key, funnel.surface, funnel.slot, funnel.blockType, funnel],
      );
    });
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("authenticates every checkout and survey route exactly as the HMAC path does", async () => {
    const cases: Array<[string, (orderId: string) => Record<string, unknown>]> = [
      ["/v1/checkout-blocks/render", () => renderBody(tenantA)],
      [
        "/v1/checkout-blocks/event",
        () => ({
          tenantId: tenantA,
          blockKey: "missing-block",
          cartToken: "cart-1",
          slot: CHECKOUT_SLOT,
          surface: "checkout",
          event: "accept",
          variantId: V(1),
        }),
      ],
      [
        "/v1/surveys/impression",
        (orderId) => ({
          tenantId: tenantA,
          surveyKey: SURVEY,
          orderId,
          surface: "thank_you",
          slot: "thank_you_after_details",
        }),
      ],
      [
        "/v1/surveys/submit",
        (orderId) => ({
          tenantId: tenantA,
          surveyKey: SURVEY,
          orderId,
          selectedOptionKey: "instagram",
        }),
      ],
      [
        "/v1/surveys/clarify",
        (orderId) => ({ tenantId: tenantA, surveyKey: SURVEY, orderId, freeText: "answer" }),
      ],
    ];
    for (const [index, [path, body]] of cases.entries()) {
      const orderId = `gid://shopify/Order/${9100 + index}`;
      h.hostPort.setOrderSummary(orderId, {
        status: "found",
        order: { orderId, createdAtMs: clock, customerId: "gid://shopify/Customer/1" },
      });
      const viaBearer = await bearer(path, body(String(9100 + index)), sessionToken(clock));
      const viaHmac = await h.signedPost(path, body(String(9200 + index)));
      expect([path, viaBearer.status]).toEqual([path, viaHmac.status]);
      expect(viaBearer.status).not.toBe(401);
      expect(viaBearer.headers.get("cache-control")).toBe("private, no-store");
      expect(viaBearer.headers.get("access-control-allow-origin")).toBe("*");
      expect(viaBearer.headers.get("access-control-allow-credentials")).toBeNull();
      // Bearer responses are not HMAC-signed: the extension has no key to check them with.
      expect(viaBearer.headers.get("x-archway-signature")).toBeNull();
    }
    const render = await bearer(
      "/v1/checkout-blocks/render",
      renderBody(tenantA),
      sessionToken(clock),
    );
    expect(render.status).toBe(200);
    expect(await render.json()).toMatchObject({ contract: "CHECKOUTBLOCKS1", tenantId: tenantA });
  });

  it("accepts dest with or without https:// and a matching X-Archway-Tenant-Id in any case", async () => {
    for (const dest of [SHOP_A, `https://${SHOP_A}`]) {
      const res = await bearer(
        "/v1/checkout-blocks/render",
        renderBody(tenantA),
        sessionToken(clock, { dest }),
        { "x-archway-tenant-id": tenantA.toUpperCase() },
      );
      expect(res.status).toBe(200);
    }
  });

  it.each([
    ["checkout UI (bare-host dest, with sub)", SHOP_A, true],
    ["checkout UI (bare-host dest, guest)", SHOP_A, false],
    ["customer account (https dest, with sub)", `https://${SHOP_A}`, true],
    ["customer account (https dest, guest)", `https://${SHOP_A}`, false],
  ])("accepts Shopify's documented %s session token without iss", async (_label, dest, withSub) => {
    const res = await bearer(
      "/v1/checkout-blocks/render",
      renderBody(tenantA),
      documentedSessionToken(clock, dest, withSub),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    // Omitting `iss` never loosens the shop binding: the same claims for another tenant's shop are refused.
    await expectRefused(
      await bearer(
        "/v1/checkout-blocks/render",
        renderBody(tenantA),
        documentedSessionToken(clock, SHOP_B, withSub),
      ),
      401,
      "invalid_session_token",
    );
  });

  it.each([
    ["wrong aud", { aud: "another-app" }],
    [
      "expired exp",
      { exp: Math.floor(Date.now() / 1000) - 120, iat: Math.floor(Date.now() / 1000) - 400 },
    ],
    ["future nbf", { nbf: Math.floor(Date.now() / 1000) + 120 }],
    ["iat in the future", { iat: Math.floor(Date.now() / 1000) + 120 }],
    [
      "exp - iat over 600",
      { exp: Math.floor(Date.now() / 1000) + 700, iat: Math.floor(Date.now() / 1000) - 5 },
    ],
    ["exp before iat", { exp: Math.floor(Date.now() / 1000) - 10 }],
    ["iss on another shop", { iss: `https://${SHOP_B}/admin` }],
    ["iss over http", { iss: `http://${SHOP_A}/admin` }],
    ["iss with a port", { iss: `https://${SHOP_A}:8443/admin` }],
    ["non-string iss", { iss: 42 }],
    ["null iss", { iss: null }],
    ["empty iss", { iss: "" }],
    ["bare-host iss", { iss: SHOP_A }],
    ["dest with a path", { dest: `https://${SHOP_A}/admin`, iss: `https://${SHOP_A}/admin` }],
    ["dest with userinfo", { dest: `https://u@${SHOP_A}` }],
    ["dest as an IP", { dest: "10.0.0.1", iss: "https://10.0.0.1/admin" }],
    ["dest upper-case", { dest: SHOP_A.toUpperCase() }],
    ["missing jti", { jti: undefined }],
    ["control char jti", { jti: "a\u0001b" }],
    ["string exp", { exp: "9999999999" }],
  ])("refuses a session token with %s", async (_label, overrides) => {
    const res = await bearer(
      "/v1/checkout-blocks/render",
      renderBody(tenantA),
      sessionToken(clock, overrides),
    );
    await expectRefused(res, 401, "invalid_session_token");
  });

  it("refuses bad signatures, other algorithms, and malformed bearer values", async () => {
    const body = renderBody(tenantA);
    await expectRefused(
      await bearer("/v1/checkout-blocks/render", body, sessionToken(clock, {}, "x".repeat(40))),
      401,
      "invalid_session_token",
    );
    await expectRefused(
      await bearer(
        "/v1/checkout-blocks/render",
        body,
        jwt({ alg: "HS512", typ: "JWT" }, sessionClaims(clock)),
      ),
      401,
      "invalid_session_token",
    );
    const unsigned = b64({ alg: "none" }) + "." + b64(sessionClaims(clock)) + ".";
    for (const value of [`Bearer ${unsigned}`, "Basic abc", "Bearer  two-spaces", "Bearer"]) {
      const res = await h.app.request("/v1/checkout-blocks/render", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: value },
        body: JSON.stringify(body),
      });
      await expectRefused(res, 401, "invalid_session_token");
    }
  });

  it("binds the token's shop to the body tenant's active Shopify connection", async () => {
    // A valid token for shop B cannot act for tenant A (cross-tenant isolation).
    await expectRefused(
      await bearer(
        "/v1/checkout-blocks/render",
        renderBody(tenantA),
        sessionToken(clock, { dest: SHOP_B, iss: `https://${SHOP_B}/admin` }),
      ),
      401,
      "invalid_session_token",
    );
    expect(
      (
        await bearer(
          "/v1/checkout-blocks/render",
          renderBody(tenantB),
          sessionToken(clock, { dest: SHOP_B, iss: `https://${SHOP_B}/admin` }),
        )
      ).status,
    ).toBe(200);
    for (const [tenant, shop] of [
      [disconnected, SHOP_C],
      [commerce, SHOP_D],
    ] as const) {
      await expectRefused(
        await bearer(
          "/v1/surveys/submit",
          { tenantId: tenant, surveyKey: SURVEY, orderId: "1", selectedOptionKey: "instagram" },
          sessionToken(clock, { dest: shop, iss: `https://${shop}/admin` }),
        ),
        401,
        "invalid_session_token",
      );
    }
    // An uninstalled tenant loses access even with its connection row intact.
    await h.db.pool.query("update convert.tenants set status='uninstalled' where workspace_id=$1", [
      tenantB,
    ]);
    try {
      await expectRefused(
        await bearer(
          "/v1/checkout-blocks/render",
          renderBody(tenantB),
          sessionToken(clock, { dest: SHOP_B, iss: `https://${SHOP_B}/admin` }),
        ),
        401,
        "invalid_session_token",
      );
    } finally {
      await h.db.pool.query("update convert.tenants set status='active' where workspace_id=$1", [
        tenantB,
      ]);
    }
  });

  it("matches a padded mixed-case stored shop domain exactly as the shop resolver does", async () => {
    const legacy = `\t ${SHOP_B.toUpperCase()} \n`;
    await h.db.pool.query(
      "update convert.host_connections set shop_domain=$2 where workspace_id=$1",
      [tenantB, legacy],
    );
    try {
      expect(await resolveActiveShopifyTenant(h.db.pool, SHOP_B)).toBe(tenantB);
      expect(
        (
          await bearer(
            "/v1/checkout-blocks/render",
            renderBody(tenantB),
            sessionToken(clock, { dest: SHOP_B, iss: `https://${SHOP_B}/admin` }),
          )
        ).status,
      ).toBe(200);
    } finally {
      await h.db.pool.query(
        "update convert.host_connections set shop_domain=$2 where workspace_id=$1",
        [tenantB, SHOP_B],
      );
    }
  });

  it("checks X-Archway-Tenant-Id and the body tenant", async () => {
    await expectRefused(
      await bearer("/v1/checkout-blocks/render", renderBody(tenantA), sessionToken(clock), {
        "x-archway-tenant-id": tenantB,
      }),
      403,
      "tenant_mismatch",
    );
    const { tenantId: _omit, ...noTenant } = renderBody(tenantA);
    await expectRefused(
      await bearer("/v1/checkout-blocks/render", noTenant, sessionToken(clock)),
      400,
      "invalid_request",
    );
  });

  it("refuses Authorization together with X-Archway-Signature as ambiguous", async () => {
    for (const path of ["/v1/checkout-blocks/render", "/v1/post-purchase/offer"]) {
      await expectRefused(
        await bearer(path, renderBody(tenantA), sessionToken(clock), {
          "x-archway-signature": "v1=" + "0".repeat(64),
          "x-archway-timestamp": String(Math.floor(clock / 1000)),
        }),
        400,
        "ambiguous_auth",
      );
    }
  });

  it("serves post-purchase offers and changesets to a Shopify input token", async () => {
    const referenceId = randomUUID();
    const purchase = { tenantId: tenantA, referenceId, funnelKey: "recommend" };
    const token = postPurchaseToken(clock, referenceId);
    const offerRes = await bearer(
      "/v1/post-purchase/offer",
      { ...purchase, context: ppContext },
      token,
    );
    expect(offerRes.status).toBe(200);
    expect(offerRes.headers.get("cache-control")).toBe("private, no-store");
    const shown = (await offerRes.json()) as { decision: string; offer: Record<string, unknown> };
    expect(shown).toMatchObject({ decision: "show", offer: { variantId: V(4) } });

    const signed = await bearer(
      "/v1/post-purchase/sign-changeset",
      { ...purchase, offer: shown.offer, shopifyToken: token },
      token,
    );
    expect(signed.status).toBe(200);
    expect(await signed.json()).toMatchObject({ changeset: { iss: API_KEY, sub: referenceId } });

    // The HMAC path is unchanged for server-side callers.
    const hmac = await h.signedPost("/v1/post-purchase/offer", {
      ...purchase,
      referenceId: randomUUID(),
      context: ppContext,
    });
    expect(hmac.status).toBe(200);
    expect(hmac.headers.get("x-archway-signature")).toMatch(/^v1=/);
  });

  it("evaluates a bearer offer on the purchase Shopify signed, not the body cart or start time", async () => {
    const offer = (referenceId: string, token: string, context: unknown, extra = {}) =>
      bearer(
        "/v1/post-purchase/offer",
        { tenantId: tenantA, referenceId, funnelKey: "recommend", context, ...extra },
        token,
      ).then(async (res) => {
        expect(res.status).toBe(200);
        return (await res.json()) as { decision: string; timerSeconds?: number };
      });
    const smallPurchase = (referenceId: string) =>
      postPurchaseToken(clock, referenceId, SHOP_A, {
        input_data: {
          shop: { domain: SHOP_A },
          initialPurchase: {
            referenceId,
            totalPriceSet: { shopMoney: { amount: "1.00", currencyCode: "USD" } },
            lineItems: [
              {
                product: { id: 2_000_000_001, variant: { id: 1_000_000_001 } },
                quantity: 1,
                totalPriceSet: { shopMoney: { amount: "1.00", currencyCode: "USD" } },
              },
            ],
          },
        },
      });
    const inflated = {
      cart: {
        currencyCode: "USD",
        subtotalCents: 900_000,
        lines: [{ ...lines[0], unitPriceCents: 900_000, inventoryQuantity: 0, tags: ["vip"] }],
      },
    };
    const small = randomUUID();
    expect(await offer(small, smallPurchase(small), inflated)).toEqual({
      decision: "complete",
      redirectTo: "/orders/thanks",
    });

    // A token that signs no purchase lines declines; the caller's body cart is never trusted in their place.
    const unsigned = randomUUID();
    const noLines = postPurchaseToken(clock, unsigned, SHOP_A, {
      input_data: {
        shop: { domain: SHOP_A },
        initialPurchase: {
          referenceId: unsigned,
          totalPriceSet: { shopMoney: { amount: "9000.00", currencyCode: "USD" } },
        },
      },
    });
    expect(await offer(unsigned, noLines, inflated)).toEqual({
      decision: "complete",
      redirectTo: "/orders/thanks",
    });

    const control = randomUUID();
    expect(await offer(control, postPurchaseToken(clock, control), inflated)).toMatchObject({
      decision: "show",
    });

    const fresh = randomUUID();
    expect(
      await offer(fresh, postPurchaseToken(clock, fresh), ppContext, {
        stepStartedAt: clock - 59_000,
      }),
    ).toMatchObject({ decision: "show", timerSeconds: 60 });
  });

  it.each([
    ["another shop", (ref: string) => postPurchaseToken(clock, ref, SHOP_B)],
    ["another purchase", () => postPurchaseToken(clock, randomUUID())],
    ["a foreign issuer", (ref: string) => postPurchaseToken(clock, ref, SHOP_A, { iss: "evil" })],
    ["a stale token", (ref: string) => postPurchaseToken(clock - 3_600_000, ref)],
    [
      "no shop",
      (ref: string) =>
        jwt(
          { alg: "HS256" },
          { iat: Math.floor(clock / 1000), input_data: { initialPurchase: { referenceId: ref } } },
        ),
    ],
    [
      "the wrong secret",
      (ref: string) => {
        const input =
          b64({ alg: "HS256" }) +
          "." +
          b64({
            iat: Math.floor(clock / 1000),
            input_data: { initialPurchase: { referenceId: ref }, shop: { domain: SHOP_A } },
          });
        return input + "." + createHmac("sha256", "y".repeat(40)).update(input).digest("base64url");
      },
    ],
  ])("refuses a post-purchase token for %s", async (_label, mint) => {
    const referenceId = randomUUID();
    const res = await bearer(
      "/v1/post-purchase/offer",
      { tenantId: tenantA, referenceId, context: ppContext },
      mint(referenceId),
    );
    await expectRefused(res, 401, "invalid_session_token");
  });

  it("refuses a post-purchase token without Shopify's iss, sub or jti even with a body tenant", async () => {
    const cases: [string, (ref: string) => Record<string, unknown>][] = [
      ["iss as the API key", () => ({ iss: API_KEY })],
      ["iss as the shop URL", () => ({ iss: `https://${SHOP_A}` })],
      ["no iss", () => ({ iss: undefined })],
      ["no sub", () => ({ sub: undefined })],
      ["a sub for another purchase", () => ({ sub: randomUUID() })],
      ["no jti", () => ({ jti: undefined })],
      ["an empty jti", () => ({ jti: "" })],
      ["a changeset claim", () => ({ changes: [] })],
    ];
    for (const [label, extra] of cases) {
      const referenceId = randomUUID();
      const res = await bearer(
        "/v1/post-purchase/offer",
        { tenantId: tenantA, referenceId, funnelKey: "recommend", context: ppContext },
        postPurchaseToken(clock, referenceId, SHOP_A, extra(referenceId)),
      );
      expect(res.status, label).toBe(401);
      expect(await res.json(), label).toEqual({ error: "invalid_session_token" });
    }
  });

  it("checks the tenant header and the tenant's connection on post-purchase", async () => {
    const referenceId = randomUUID();
    const token = postPurchaseToken(clock, referenceId);
    await expectRefused(
      await bearer(
        "/v1/post-purchase/offer",
        { tenantId: tenantA, referenceId, context: ppContext },
        token,
        { "x-archway-tenant-id": tenantB },
      ),
      403,
      "tenant_mismatch",
    );
    await expectRefused(
      await bearer(
        "/v1/post-purchase/offer",
        { tenantId: tenantB, referenceId, context: ppContext },
        token,
      ),
      401,
      "invalid_session_token",
    );
  });

  /** A fresh purchase with a shown offer, so each changeset case owns its ledger row. */
  async function shownOffer(): Promise<{
    purchase: { tenantId: string; referenceId: string; funnelKey: string };
    token: string;
    offer: Record<string, unknown>;
  }> {
    const referenceId = randomUUID();
    const purchase = { tenantId: tenantA, referenceId, funnelKey: "recommend" };
    const token = postPurchaseToken(clock, referenceId);
    const res = await bearer("/v1/post-purchase/offer", { ...purchase, context: ppContext }, token);
    expect(res.status).toBe(200);
    const shown = (await res.json()) as { decision: string; offer: Record<string, unknown> };
    expect(shown.decision).toBe("show");
    return { purchase, token, offer: shown.offer };
  }

  it("treats the bearer token as authoritative on sign-changeset", async () => {
    // Bearer and an identical body token.
    {
      const { purchase, token, offer } = await shownOffer();
      const res = await bearer(
        "/v1/post-purchase/sign-changeset",
        { ...purchase, offer, shopifyToken: token },
        token,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ changeset: { sub: purchase.referenceId } });
    }
    // Bearer alone: the body token may be omitted.
    {
      const { purchase, token, offer } = await shownOffer();
      const res = await bearer("/v1/post-purchase/sign-changeset", { ...purchase, offer }, token);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ changeset: { sub: purchase.referenceId } });
    }
    // Bearer plus a different, independently valid token for the same purchase: refused, nothing signed.
    {
      const { purchase, token, offer } = await shownOffer();
      const other = postPurchaseToken(clock, purchase.referenceId, SHOP_A, { jti: randomUUID() });
      expect(other).not.toBe(token);
      await expectRefused(
        await bearer(
          "/v1/post-purchase/sign-changeset",
          { ...purchase, offer, shopifyToken: other },
          token,
        ),
        401,
        "invalid_shopify_token",
      );
      // The refusal claimed no ledger row: the matching token still signs exactly once.
      const ok = await bearer("/v1/post-purchase/sign-changeset", { ...purchase, offer }, token);
      expect(ok.status).toBe(200);
    }
    // A shorter body token is refused without a length-mismatch exception.
    {
      const { purchase, token, offer } = await shownOffer();
      await expectRefused(
        await bearer(
          "/v1/post-purchase/sign-changeset",
          { ...purchase, offer, shopifyToken: token.slice(0, -1) },
          token,
        ),
        401,
        "invalid_shopify_token",
      );
    }
  });

  it("keeps the HMAC sign-changeset path verifying the body token", async () => {
    const referenceId = randomUUID();
    const purchase = { tenantId: tenantA, referenceId, funnelKey: "recommend" };
    const offerRes = await h.signedPost("/v1/post-purchase/offer", {
      ...purchase,
      context: ppContext,
    });
    const { offer } = (await offerRes.json()) as { offer: Record<string, unknown> };
    const missing = await h.signedPost("/v1/post-purchase/sign-changeset", { ...purchase, offer });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "missing_shopify_token" });
    const wrong = await h.signedPost("/v1/post-purchase/sign-changeset", {
      ...purchase,
      offer,
      shopifyToken: postPurchaseToken(clock, randomUUID()),
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "invalid_shopify_token" });
    const ok = await h.signedPost("/v1/post-purchase/sign-changeset", {
      ...purchase,
      offer,
      shopifyToken: postPurchaseToken(clock, referenceId),
    });
    expect(ok.status).toBe(200);
  });

  describe("multi-tenant post-purchase without a body tenant", () => {
    const SHOP_UNKNOWN = "shop-unknown.myshopify.com";
    const SHOP_PAUSED = "shop-paused.myshopify.com";
    const SHOP_UNINSTALLED = "shop-uninstalled.myshopify.com";
    const SHOP_DUPLICATE = "shop-duplicate.myshopify.com";
    let paused: string;

    /** Shopify's documented post-purchase claims: `iss: "shopify"` and `sub` is the purchase reference. */
    const specToken = (referenceId: string, shop = SHOP_A, extra: Record<string, unknown> = {}) =>
      postPurchaseToken(clock, referenceId, shop, { iss: "shopify", sub: referenceId, ...extra });

    async function refusedWithCors(res: Response, status: number, error: string) {
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      await expectRefused(res, status, error);
    }

    async function setStatus(tenantId: string, status: string) {
      await withTenantTransaction(h.db.pool, tenantId, (client) =>
        client.query("update convert.tenants set status = $2 where workspace_id = $1", [
          tenantId,
          status,
        ]),
      );
    }

    beforeAll(async () => {
      paused = await h.provisionTenant("8011", false);
      await connect(h, paused, "shopify", SHOP_PAUSED);
      await setStatus(paused, "paused");
      const uninstalled = await h.provisionTenant("8012", false);
      await connect(h, uninstalled, "shopify", SHOP_UNINSTALLED);
      await setStatus(uninstalled, "uninstalled");
      // A second active Shopify tenant (another deployment) can never claim a bound shop, so no shop is ambiguous.
      const first = await h.provisionTenant("8013", false);
      await connect(h, first, "shopify", SHOP_DUPLICATE);
      const second = (
        await provisionTenant(h.db.pool, {
          tenantKey: "shop:shopify:shopify-eu:8014",
          host: "shopify",
          deployment: "shopify-eu",
        })
      ).tenantId;
      await expect(
        withTenantTransaction(h.db.pool, second, (client) =>
          client.query(
            `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
             values ($1, 'shopify', 'shopify-eu', $2, '2026-10', 'active')`,
            [second, SHOP_DUPLICATE.toUpperCase()],
          ),
        ),
      ).rejects.toMatchObject({ code: "23505" });
      expect(await resolveActiveShopifyTenant(h.db.pool, SHOP_DUPLICATE)).toBe(first);
    });

    it("resolves the tenant from the token's shop and signs one changeset per purchase", async () => {
      const referenceId = randomUUID();
      const purchase = { referenceId, funnelKey: "recommend" };
      const token = specToken(referenceId);
      const offerRes = await bearer(
        "/v1/post-purchase/offer",
        { ...purchase, context: ppContext },
        token,
      );
      expect(offerRes.status).toBe(200);
      expect(offerRes.headers.get("cache-control")).toBe("private, no-store");
      expect(offerRes.headers.get("access-control-allow-origin")).toBe("*");
      const shown = (await offerRes.json()) as { decision: string; offer: Record<string, unknown> };
      expect(shown).toMatchObject({ decision: "show", offer: { variantId: V(4) } });

      const signed = await bearer(
        "/v1/post-purchase/sign-changeset",
        { ...purchase, offer: shown.offer },
        token,
      );
      expect(signed.status).toBe(200);
      expect(await signed.json()).toMatchObject({ changeset: { iss: API_KEY, sub: referenceId } });
      const ledger = await withTenantTransaction(h.db.pool, tenantA, (client) =>
        client.query(
          "select funnel_key, step_key from convert.post_purchase_changeset_ledger where reference_id = $1",
          [referenceId],
        ),
      );
      expect(ledger.rows).toEqual([{ funnel_key: "recommend", step_key: "first" }]);

      await refusedWithCors(
        await bearer(
          "/v1/post-purchase/sign-changeset",
          { ...purchase, offer: shown.offer },
          token,
        ),
        409,
        "changeset_already_signed",
      );
    });

    it("accepts iss shopify and refuses a foreign iss or a sub that is not the purchase", async () => {
      const referenceId = randomUUID();
      const ok = await bearer(
        "/v1/post-purchase/offer",
        { tenantId: tenantA, referenceId, context: ppContext },
        specToken(referenceId),
      );
      expect(ok.status).toBe(200);
      for (const [body, token] of [
        [{ referenceId, context: ppContext }, specToken(referenceId, SHOP_A, { iss: "evil" })],
        [{ referenceId, context: ppContext }, specToken(referenceId, SHOP_A, { sub: "other" })],
        [
          { tenantId: tenantA, referenceId, context: ppContext },
          specToken(referenceId, SHOP_A, { sub: randomUUID() }),
        ],
        [{ referenceId, context: ppContext }, specToken(referenceId, SHOP_A, { sub: 1 })],
      ] as const) {
        await refusedWithCors(
          await bearer("/v1/post-purchase/offer", body, token),
          401,
          "invalid_session_token",
        );
      }
    });

    it.each([
      ["a missing iss", { iss: undefined }],
      ["iss set to the API key", { iss: API_KEY }],
      ["iss set to the shop URL", { iss: `https://${SHOP_A}` }],
      ["a missing sub", { sub: undefined }],
      ["a sub that is not the purchase", { sub: randomUUID() }],
    ])(
      "requires Shopify's iss and sub without a body tenant: refuses %s",
      async (_label, claims) => {
        for (const path of ["/v1/post-purchase/offer", "/v1/post-purchase/sign-changeset"]) {
          const referenceId = randomUUID();
          await refusedWithCors(
            await bearer(
              path,
              { referenceId, funnelKey: "recommend", context: ppContext, offer: {} },
              specToken(referenceId, SHOP_A, claims),
            ),
            401,
            "invalid_session_token",
          );
        }
      },
    );

    it.each([
      [
        "an expired token",
        (ref: string) => specToken(ref, SHOP_A, { iat: Math.floor(clock / 1000) - 3600 }),
      ],
      [
        "the wrong secret",
        (ref: string) =>
          jwt(
            { alg: "HS256" },
            {
              iat: Math.floor(clock / 1000),
              iss: "shopify",
              sub: ref,
              input_data: { initialPurchase: { referenceId: ref }, shop: { domain: SHOP_A } },
            },
            "y".repeat(40),
          ),
      ],
      ["a malformed token", () => "not.a.jwt"],
    ])(
      "authenticates %s before comparing an explicit body tenant with X-Archway-Tenant-Id",
      async (_label, mint) => {
        for (const path of ["/v1/post-purchase/offer", "/v1/post-purchase/sign-changeset"]) {
          const referenceId = randomUUID();
          await refusedWithCors(
            await bearer(
              path,
              {
                tenantId: tenantA,
                referenceId,
                funnelKey: "recommend",
                context: ppContext,
                offer: {},
              },
              mint(referenceId),
              { "x-archway-tenant-id": tenantB },
            ),
            401,
            "invalid_session_token",
          );
        }
      },
    );

    it.each([
      ["an unknown shop", SHOP_UNKNOWN],
      ["a disconnected shop", SHOP_C],
      ["a commerce-only shop", SHOP_D],
      ["a paused tenant", SHOP_PAUSED],
      ["an uninstalled tenant", SHOP_UNINSTALLED],
    ])("fails closed for %s", async (_label, shop) => {
      for (const path of ["/v1/post-purchase/offer", "/v1/post-purchase/sign-changeset"]) {
        const referenceId = randomUUID();
        await refusedWithCors(
          await bearer(
            path,
            { referenceId, context: ppContext, offer: {} },
            specToken(referenceId, shop),
          ),
          401,
          "invalid_session_token",
        );
      }
    });

    it("checks X-Archway-Tenant-Id against the resolved tenant only after authenticating", async () => {
      const referenceId = randomUUID();
      const token = specToken(referenceId);
      const body = { referenceId, context: ppContext };
      for (const header of [tenantB, "not-a-uuid"]) {
        await refusedWithCors(
          await bearer("/v1/post-purchase/offer", body, token, { "x-archway-tenant-id": header }),
          403,
          "tenant_mismatch",
        );
      }
      // An unauthenticated caller learns nothing about tenants: the token fails first.
      await refusedWithCors(
        await bearer("/v1/post-purchase/offer", body, specToken(randomUUID()), {
          "x-archway-tenant-id": tenantB,
        }),
        401,
        "invalid_session_token",
      );
      const matching = await bearer("/v1/post-purchase/offer", body, token, {
        "x-archway-tenant-id": tenantA.toUpperCase(),
      });
      expect(matching.status).toBe(200);
    });

    it("keeps an explicit body tenant authoritative and validated", async () => {
      const referenceId = randomUUID();
      const token = specToken(referenceId);
      await refusedWithCors(
        await bearer(
          "/v1/post-purchase/offer",
          { tenantId: "nope", referenceId, context: ppContext },
          token,
        ),
        400,
        "invalid_request",
      );
      await refusedWithCors(
        await bearer(
          "/v1/post-purchase/offer",
          { tenantId: null, referenceId, context: ppContext },
          token,
        ),
        400,
        "invalid_request",
      );
      await refusedWithCors(
        await bearer(
          "/v1/post-purchase/offer",
          { tenantId: tenantB, referenceId, context: ppContext },
          token,
        ),
        401,
        "invalid_session_token",
      );
      await refusedWithCors(
        await bearer(
          "/v1/post-purchase/offer",
          { tenantId: tenantA, referenceId, context: ppContext },
          token,
          { "x-archway-tenant-id": tenantB },
        ),
        403,
        "tenant_mismatch",
      );
    });

    it("still requires a body tenant on the HMAC path and on checkout routes", async () => {
      // Otherwise valid HMAC payloads for both endpoints, omitting only tenantId.
      const referenceId = randomUUID();
      const purchase = { tenantId: tenantA, referenceId, funnelKey: "recommend" };
      const offerRes = await h.signedPost("/v1/post-purchase/offer", {
        ...purchase,
        context: ppContext,
      });
      expect(offerRes.status).toBe(200);
      const { offer } = (await offerRes.json()) as { offer: Record<string, unknown> };
      const { tenantId: _tenant, ...withoutTenant } = purchase;
      for (const [path, body] of [
        ["/v1/post-purchase/offer", { ...withoutTenant, context: ppContext }],
        [
          "/v1/post-purchase/sign-changeset",
          { ...withoutTenant, offer, shopifyToken: postPurchaseToken(clock, referenceId) },
        ],
      ] as const) {
        await expectRefused(await h.signedPost(path, body), 400, "invalid_request");
      }
      const { tenantId: _omit, ...noTenant } = renderBody(tenantA);
      await refusedWithCors(
        await bearer("/v1/checkout-blocks/render", noTenant, sessionToken(clock)),
        400,
        "invalid_request",
      );
    });
  });

  describe("Cache-Control on early extension errors", () => {
    const EXTENSION_PATHS = [
      "/v1/checkout-blocks/render",
      "/v1/checkout-blocks/event",
      "/v1/surveys/impression",
      "/v1/surveys/submit",
      "/v1/surveys/clarify",
      "/v1/post-purchase/offer",
      "/v1/post-purchase/sign-changeset",
    ];
    const expectPrivate = (res: Response, status: number, path: string) => {
      expect([path, res.status]).toEqual([path, status]);
      expect([path, res.headers.get("cache-control")]).toEqual([path, "private, no-store"]);
    };

    it("marks 400 route rejections private", async () => {
      for (const path of EXTENSION_PATHS) {
        expectPrivate(await h.signedPost(path, { tenantId: tenantA }), 400, path);
      }
    });

    it("marks 401 HMAC signature refusals private", async () => {
      for (const path of EXTENSION_PATHS) {
        const res = await h.app.request(path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-archway-signature": "v1=" + "0".repeat(64),
            "x-archway-timestamp": String(Math.floor(Date.now() / 1000)),
          },
          body: JSON.stringify({ tenantId: tenantA }),
        });
        expectPrivate(res, 401, path);
      }
    });

    it("marks 403 route refusals private", async () => {
      const referenceId = randomUUID();
      const purchase = { tenantId: tenantA, referenceId, funnelKey: "recommend" };
      const offerRes = await h.signedPost("/v1/post-purchase/offer", {
        ...purchase,
        context: ppContext,
      });
      const { offer } = (await offerRes.json()) as { offer: Record<string, unknown> };
      const res = await h.signedPost("/v1/post-purchase/sign-changeset", {
        ...purchase,
        offer: { ...offer, expiresAt: (offer["expiresAt"] as number) + 1 },
        shopifyToken: postPurchaseToken(clock, referenceId),
      });
      expectPrivate(res, 403, "/v1/post-purchase/sign-changeset");
      expect(await res.json()).toEqual({ error: "invalid_offer" });
    });

    it("marks 413 oversized bodies private on every extension path", async () => {
      const oversized = JSON.stringify({
        tenantId: tenantA,
        pad: "x".repeat(MAX_SIGNED_BODY_BYTES + 1),
      });
      for (const path of EXTENSION_PATHS) {
        for (const auth of [
          { authorization: `Bearer ${sessionToken(clock)}` },
          {
            "x-archway-signature": "v1=" + "0".repeat(64),
            "x-archway-timestamp": String(Math.floor(Date.now() / 1000)),
          },
        ]) {
          const res = await h.app.request(path, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(oversized)),
              ...auth,
            },
            body: oversized,
          });
          expectPrivate(res, 413, path);
        }
      }
    });

    it("marks 404s under extension prefixes private", async () => {
      for (const path of [
        "/v1/checkout-blocks/nope",
        "/v1/surveys/nope",
        "/v1/post-purchase/nope",
      ]) {
        const res = await h.app.request(path, { method: "GET" });
        expect(res.headers.get("cache-control")).toBe("private, no-store");
      }
    });

    it("marks 500 internal errors private", async () => {
      const original = h.hostPort.resolveCatalogVariants.bind(h.hostPort);
      h.hostPort.resolveCatalogVariants = () => Promise.reject(new Error("boom: host down"));
      try {
        const referenceId = randomUUID();
        for (const res of [
          await h.signedPost("/v1/post-purchase/offer", {
            tenantId: tenantA,
            referenceId,
            funnelKey: "recommend",
            context: ppContext,
          }),
          await bearer(
            "/v1/post-purchase/offer",
            { tenantId: tenantA, referenceId, funnelKey: "recommend", context: ppContext },
            postPurchaseToken(clock, referenceId),
          ),
        ]) {
          expectPrivate(res, 500, "/v1/post-purchase/offer");
          expect(await res.json()).toEqual({ error: "internal_error" });
        }
      } finally {
        h.hostPort.resolveCatalogVariants = original;
      }
    });

    it("marks 429 pre-auth and tenant rate limits private", async () => {
      const limited = createApp({
        pool: h.db.pool,
        hostPort: h.hostPort,
        subjectHashKey: SUBJECT_KEY,
        resolveAdminSession: adminSessions,
        providerSecret: PROVIDER_SECRET,
        dedupeReplays: false,
        shopifyApiKey: API_KEY,
        shopifyAppSecret: new Secret(APP_SECRET),
        postPurchaseSigningKey: new Secret(randomUUID()),
        now: () => new Date(clock),
        rateLimits: { surveys: { capacity: 1, refillPerSecond: 0.001 } },
      });
      const post = (token: string, orderId: string) =>
        limited.request("/v1/surveys/submit", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({
            tenantId: tenantA,
            surveyKey: SURVEY,
            orderId,
            selectedOptionKey: "instagram",
          }),
        });
      // Tenant bucket (capacity 1): the second authenticated write is limited.
      expect((await post(sessionToken(clock), "9301")).status).not.toBe(429);
      expectPrivate(await post(sessionToken(clock), "9302"), 429, "/v1/surveys/submit");
      // Pre-auth IP bucket: unauthenticated noise is limited before auth runs, and still private.
      let preAuth: Response | undefined;
      for (let i = 0; i < 40 && preAuth === undefined; i++) {
        const res = await post("not-a-token", String(9400 + i));
        if (res.status === 429) preAuth = res;
        else expectPrivate(res, 401, "/v1/surveys/submit");
      }
      expect(preAuth).toBeDefined();
      expectPrivate(preAuth!, 429, "/v1/surveys/submit");
    });
  });

  it("answers Shopify's required wildcard CORS for every extension worker origin", async () => {
    const paths = [
      "/v1/checkout-blocks/render",
      "/v1/checkout-blocks/event",
      "/v1/surveys/impression",
      "/v1/surveys/submit",
      "/v1/surveys/clarify",
      "/v1/post-purchase/offer",
      "/v1/post-purchase/sign-changeset",
    ];
    // Shopify worker origins can change: the CDN origin and any other worker origin get the same answer.
    for (const origin of [SHOPIFY_EXTENSION_ORIGIN, "https://checkout-worker.shopify.example"]) {
      for (const path of paths) {
        const preflight = await h.app.request(path, {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "authorization, content-type",
          },
        });
        expect([origin, path, preflight.status]).toEqual([origin, path, 204]);
        expect(Object.fromEntries(preflight.headers)).toMatchObject({
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "Authorization, Content-Type, X-Archway-Tenant-Id",
          "access-control-max-age": "600",
          "cache-control": "private, no-store",
        });
        expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
      }
      const post = await bearer(
        "/v1/checkout-blocks/render",
        renderBody(tenantA),
        sessionToken(clock),
        { origin },
      );
      expect([origin, post.status]).toEqual([origin, 200]);
      expect(post.headers.get("access-control-allow-origin")).toBe("*");
      expect(post.headers.get("cache-control")).toBe("private, no-store");
      expect(post.headers.get("access-control-allow-credentials")).toBeNull();
    }
    // An auth failure still carries the CORS answer, so the extension can read the error, and still no credentials.
    const denied = await bearer("/v1/checkout-blocks/render", renderBody(tenantA), "not-a-token", {
      origin: "https://checkout-worker.shopify.example",
    });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("access-control-allow-origin")).toBe("*");
    expect(denied.headers.get("access-control-allow-credentials")).toBeNull();
    // Offers use the storefront CORS policy (storefront token headers), not the extension one.
    const offers = await h.app.request("/v1/offers", {
      method: "OPTIONS",
      headers: { origin: SHOPIFY_EXTENSION_ORIGIN },
    });
    expect(offers.headers.get("access-control-allow-headers")).toContain(
      "X-Archway-Storefront-Token",
    );
    expect(offers.headers.get("access-control-allow-credentials")).toBeNull();
  });
});

describe("without Shopify credentials", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.db.drop();
  });

  it("keeps the HMAC-only behaviour and serves no CORS", async () => {
    const tenantId = await h.provisionTenant("8101", true);
    const res = await h.app.request("/v1/checkout-blocks/render", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessionToken(Date.now())}`,
      },
      body: JSON.stringify(renderBody(tenantId)),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_signature" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    for (const path of ["/v1/checkout-blocks/render", "/v1/post-purchase/offer"]) {
      for (const origin of [SHOPIFY_EXTENSION_ORIGIN, "https://checkout-worker.shopify.example"]) {
        const preflight = await h.app.request(path, {
          method: "OPTIONS",
          headers: { origin, "access-control-request-method": "POST" },
        });
        expect(preflight.status).not.toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
        expect(preflight.headers.get("access-control-allow-methods")).toBeNull();
      }
    }
  });
});

describe("verifyShopifyCheckoutSessionToken", () => {
  const appSecret = new Secret(APP_SECRET);
  const now = Date.now();

  it("returns the shop, audience, token id and the customer sub when Shopify sent one", () => {
    const claims = sessionClaims(now, { dest: `https://${SHOP_A}` });
    const verify = (token: string) =>
      verifyShopifyCheckoutSessionToken(token, { apiKey: API_KEY, appSecret, nowMs: now });
    expect(verify(jwt({ alg: "HS256" }, claims))).toEqual({
      shopDomain: SHOP_A,
      aud: API_KEY,
      jti: claims.jti,
      sub: "gid://shopify/Customer/1",
    });
    const guest = sessionClaims(now, { sub: undefined });
    expect(verify(jwt({ alg: "HS256" }, guest))).toEqual({
      shopDomain: SHOP_A,
      aud: API_KEY,
      jti: guest.jti,
    });
    for (const sub of [42, "", "a\u0000b", "x".repeat(129)]) {
      expect(() => verify(jwt({ alg: "HS256" }, sessionClaims(now, { sub })))).toThrow(
        ShopifySessionTokenError,
      );
    }
  });

  it("accepts the documented claim set without iss and binds dest only", () => {
    for (const dest of [SHOP_A, `https://${SHOP_A}`]) {
      const verified = verifyShopifyCheckoutSessionToken(documentedSessionToken(now, dest, true), {
        apiKey: API_KEY,
        appSecret,
        nowMs: now,
      });
      expect(verified.shopDomain).toBe(SHOP_A);
    }
  });

  it("still rejects a present iss that is not an https URL on the dest shop", () => {
    for (const iss of [42, null, "", SHOP_A, `https://${SHOP_B}`, `http://${SHOP_A}`, ["x"]]) {
      expect(() =>
        verifyShopifyCheckoutSessionToken(sessionToken(now, { iss }), {
          apiKey: API_KEY,
          appSecret,
          nowMs: now,
        }),
      ).toThrow(/issuer/);
    }
  });

  it.each([
    ["two parts", (t: string) => t.split(".").slice(0, 2).join(".")],
    ["four parts", (t: string) => t + ".x"],
    ["padded base64", (t: string) => t + "="],
    ["non-canonical base64", (t: string) => t.slice(0, -1) + (t.endsWith("A") ? "B" : "A")],
    [
      "standard base64 alphabet",
      (t: string) => t.slice(0, t.lastIndexOf(".") + 1) + "+" + t.slice(t.lastIndexOf(".") + 2),
    ],
  ])("rejects %s", (_label, mutate) => {
    const token = mutate(sessionToken(now));
    expect(() =>
      verifyShopifyCheckoutSessionToken(token, { apiKey: API_KEY, appSecret, nowMs: now }),
    ).toThrow();
  });

  it("rejects a short secret, malformed JSON and a non-JWT typ", () => {
    expect(() =>
      verifyShopifyCheckoutSessionToken(sessionToken(now, {}, "short"), {
        apiKey: API_KEY,
        appSecret: new Secret("short"),
        nowMs: now,
      }),
    ).toThrow(/secret/);
    const garbage = Buffer.from("{not json").toString("base64url");
    const input = b64({ alg: "HS256" }) + "." + garbage;
    const token = input + "." + createHmac("sha256", APP_SECRET).update(input).digest("base64url");
    expect(() =>
      verifyShopifyCheckoutSessionToken(token, { apiKey: API_KEY, appSecret, nowMs: now }),
    ).toThrow(/Malformed/);
    expect(() =>
      verifyShopifyCheckoutSessionToken(jwt({ alg: "HS256", typ: "JWS" }, sessionClaims(now)), {
        apiKey: API_KEY,
        appSecret,
        nowMs: now,
      }),
    ).toThrow(/algorithm/);
  });

  it("parses shop domains strictly", () => {
    expect(parseShopDomainClaim(SHOP_A)).toBe(SHOP_A);
    expect(parseShopDomainClaim(`https://${SHOP_A}`)).toBe(SHOP_A);
    for (const bad of [
      "localhost",
      `http://${SHOP_A}`,
      `https://${SHOP_A}:443`,
      `https://${SHOP_A}/`,
      `${SHOP_A}?x=1`,
      `${SHOP_A}#x`,
      "1.2.3.4",
      `-bad.${SHOP_A}`,
      `${"a".repeat(64)}.myshopify.com`,
      `${"a.".repeat(127)}com`,
      "",
      42,
    ]) {
      expect(parseShopDomainClaim(bad)).toBeUndefined();
    }
  });
});
