import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CHANGESET_TTL_SECONDS,
  ShopifyTokenError,
  signShopifyChangesetJwt,
  verifyShopifyPostPurchaseToken,
} from "../src/index.ts";

const appSecret = randomUUID();
const nowMs = 1_800_000_000_500;
const iat = Math.floor(nowMs / 1000);
const referenceId = randomUUID();
const payload = { iat, input_data: { initialPurchase: { referenceId } } };
const params = {
  apiKey: randomUUID(),
  appSecret,
  referenceId,
  nowMs,
  jti: randomUUID(),
  title: "Extra item",
  offer: {
    stepKey: "first",
    variantId: "gid://shopify/ProductVariant/123",
    unitPriceCents: 2500,
    discountPercent: 15,
    currencyCode: "USD",
    expiresAt: nowMs + 60_000,
    offerToken: "a".repeat(64),
  },
};
function jwt(data: object, alg = "HS256") {
  const input = [{ alg, typ: "JWT" }, data]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  return input + "." + createHmac("sha256", appSecret).update(input).digest("base64url");
}

const verify = (input: string) =>
  verifyShopifyPostPurchaseToken(input, appSecret, { nowMs, expectedReferenceId: referenceId })
    .payload;
const strict = {
  nowMs,
  expectedReferenceId: referenceId,
  expectedShopDomain: "Shop-A.myshopify.com",
  requireShopifyIssuer: true,
  requireSubject: true,
  requireJti: true,
};
const strictPayload = {
  iat,
  iss: "shopify",
  sub: referenceId,
  jti: randomUUID(),
  input_data: {
    shop: { domain: "shop-a.myshopify.com" },
    initialPurchase: {
      referenceId,
      customerId: 77,
      destinationCountryCode: "CA",
      totalPriceSet: {
        shopMoney: { amount: "45.50", currencyCode: "USD" },
        presentmentMoney: { amount: 61.25, currencyCode: "CAD" },
      },
      lineItems: [
        {
          product: { id: 10, variant: { id: 20 } },
          quantity: 2,
          totalPriceSet: { shopMoney: { amount: "40.00", currencyCode: "USD" } },
        },
        { product: { id: "gid://shopify/Product/11", variant: { id: "21" } }, quantity: 1 },
      ],
    },
  },
};

describe("Shopify post-purchase tokens", () => {
  it("verifies the signed purchase, algorithm, age, expiry and reference", () => {
    const token = jwt(payload);
    expect(verify(token)).toEqual(payload);
    // Tolerates small forward clock skew (up to 60s default) while rejecting excessive skew.
    expect(verify(jwt({ ...payload, iat: iat + 5 }))).toEqual({ ...payload, iat: iat + 5 });
    for (const invalid of [
      jwt(payload, "none"),
      jwt({ ...payload, iat: iat - 301 }),
      jwt({ ...payload, iat: iat + 61 }),
      jwt({ ...payload, exp: iat - 60 }),
      jwt({ iat }),
      jwt({}),
      jwt({ ...payload, iat: String(iat) }),
      token.replace(/^[^.]+/, "bad"),
      token.slice(0, -1),
      token + "=",
      token + ".extra",
    ])
      expect(() => verify(invalid)).toThrow(ShopifyTokenError);
    expect(() => verifyShopifyPostPurchaseToken(token, "too-short", { nowMs })).toThrow(
      ShopifyTokenError,
    );
    expect(() =>
      verifyShopifyPostPurchaseToken(token, appSecret, { nowMs, expectedReferenceId: "different" }),
    ).toThrow(ShopifyTokenError);
    expect(() =>
      verifyShopifyPostPurchaseToken(token, appSecret, { nowMs: nowMs + 2000, maxAgeSeconds: 1 }),
    ).toThrow(ShopifyTokenError);
  });
  it("signs exact numeric add_variant and percentage terms", () => {
    const result = signShopifyChangesetJwt(params);
    const expected = {
      iss: params.apiKey,
      jti: params.jti,
      iat,
      exp: iat + 300,
      sub: referenceId,
      changes: [
        {
          type: "add_variant",
          variantID: 123,
          quantity: 1,
          discount: { value: 15, valueType: "percentage", title: params.title },
        },
      ],
    };
    expect(result.changeset).toEqual(expected);
    expect(result.token).toBe(jwt(expected));
    expect(() => verifyShopifyPostPurchaseToken(result.token, appSecret, { nowMs })).toThrow(
      "Not an input token",
    );
    const fullPrice = signShopifyChangesetJwt({
      ...params,
      offer: { ...params.offer, variantId: "321", discountPercent: 0 },
    });
    expect(fullPrice.changeset.changes).toEqual([
      { type: "add_variant", variantID: 321, quantity: 1 },
    ]);
  });
  it("rejects expired, nonchargeable and invalid terms", () => {
    for (const patch of [
      { expiresAt: nowMs },
      { discountPercent: 101 },
      { discountPercent: 100 },
      { unitPriceCents: -1 },
      { variantId: "gid://shopify/Product/123" },
      { variantId: "0" },
      { variantId: "9007199254740992" },
      {
        attributeBinding: { mode: "requires_configuration" as const, configuratorFlowKey: "flow" },
      },
      {
        attributeBinding: { mode: "inherit_from_cart" as const, requiredKeys: ["design"] },
        customAttributes: [],
      },
      { stepKey: "a".repeat(129) },
      { stepKey: "first\u202e" },
      { stepKey: "fi\nrst" },
      { variantId: "1".repeat(257) },
      {
        customAttributes: Array.from({ length: 11 }, (_, i) => ({ key: `k${i}`, value: "v" })),
      },
    ])
      expect(() =>
        signShopifyChangesetJwt({ ...params, offer: { ...params.offer, ...patch } }),
      ).toThrow(ShopifyTokenError);
  });
  it("persists signed customAttributes via set_metafield alongside add_variant for bound offers", () => {
    const bound = signShopifyChangesetJwt({
      ...params,
      offer: {
        ...params.offer,
        attributeBinding: { mode: "inherit_from_cart", requiredKeys: ["design"] },
        customAttributes: [{ key: "design", value: "stripe" }],
      },
    });
    expect(bound.changeset.changes).toEqual([
      {
        type: "add_variant",
        variantID: 123,
        quantity: 1,
        discount: { value: 15, valueType: "percentage", title: params.title },
      },
      {
        type: "set_metafield",
        namespace: "archway_convert",
        key: "post_purchase_attrs_first",
        value: JSON.stringify([{ key: "design", value: "stripe" }]),
        valueType: "json_string",
      },
    ]);
  });
  it("expires every changeset five minutes after signing", () => {
    expect(CHANGESET_TTL_SECONDS).toBe(300);
    const { changeset } = signShopifyChangesetJwt(params);
    expect(changeset.exp).toBe(changeset.iat + 300);
  });
  it("refuses unsafe or oversized changeset titles", () => {
    for (const title of ["", "x".repeat(256), "Extra\u0000item", "Extra\u2028item", "\u200fExtra"])
      expect(() => signShopifyChangesetJwt({ ...params, title }), JSON.stringify(title)).toThrow(
        ShopifyTokenError,
      );
    expect(signShopifyChangesetJwt({ ...params, title: "x".repeat(255) }).changeset.iat).toBe(iat);
  });
  it("returns strict claims with the parsed initial purchase", () => {
    const claims = verifyShopifyPostPurchaseToken(jwt(strictPayload), appSecret, strict);
    expect(claims).toEqual({
      payload: strictPayload,
      iss: "shopify",
      sub: referenceId,
      jti: strictPayload.jti,
      shopDomain: "shop-a.myshopify.com",
      initialPurchase: {
        referenceId,
        customerId: "gid://shopify/Customer/77",
        destinationCountryCode: "CA",
        totalPriceSet: {
          shopMoney: { amount: "45.50", currencyCode: "USD" },
          presentmentMoney: { amount: "61.25", currencyCode: "CAD" },
        },
        lineItems: [
          {
            productId: "gid://shopify/Product/10",
            variantId: "gid://shopify/ProductVariant/20",
            quantity: 2,
            totalPriceSet: { shopMoney: { amount: "40.00", currencyCode: "USD" } },
          },
          {
            productId: "gid://shopify/Product/11",
            variantId: "gid://shopify/ProductVariant/21",
            quantity: 1,
          },
        ],
      },
    });
    const https = {
      ...strictPayload,
      input_data: { ...strictPayload.input_data, shop: { domain: "https://SHOP-A.myshopify.com" } },
    };
    expect(verifyShopifyPostPurchaseToken(jwt(https), appSecret, strict).shopDomain).toBe(
      "shop-a.myshopify.com",
    );
  });
  it("refuses tokens that miss a strict claim", () => {
    const { iss: _iss, sub: _sub, jti: _jti, ...bare } = strictPayload;
    const purchase = strictPayload.input_data.initialPurchase;
    const withPurchase = (patch: object) => ({
      ...strictPayload,
      input_data: { ...strictPayload.input_data, initialPurchase: { ...purchase, ...patch } },
    });
    for (const [label, data] of [
      ["missing iss", { ...bare, sub: referenceId, jti: "j" }],
      ["api-key iss", { ...strictPayload, iss: randomUUID() }],
      ["shop-url iss", { ...strictPayload, iss: "https://shop-a.myshopify.com" }],
      ["missing sub", { ...bare, iss: "shopify", jti: "j" }],
      ["wrong sub", { ...strictPayload, sub: randomUUID() }],
      ["missing jti", { ...bare, iss: "shopify", sub: referenceId }],
      ["empty jti", { ...strictPayload, jti: "" }],
      ["numeric jti", { ...strictPayload, jti: 7 }],
      ["long jti", { ...strictPayload, jti: "j".repeat(257) }],
      ["control jti", { ...strictPayload, jti: "j\u0007" }],
      [
        "other shop",
        {
          ...strictPayload,
          input_data: { ...strictPayload.input_data, shop: { domain: "shop-b.myshopify.com" } },
        },
      ],
      ["no shop", { ...strictPayload, input_data: { initialPurchase: purchase } }],
      ["changes claim", { ...strictPayload, changes: [] }],
      [
        "zero quantity",
        withPurchase({ lineItems: [{ product: { id: 1, variant: { id: 2 } }, quantity: 0 }] }),
      ],
      [
        "huge quantity",
        withPurchase({ lineItems: [{ product: { id: 1, variant: { id: 2 } }, quantity: 10_001 }] }),
      ],
      [
        "bad variant",
        withPurchase({ lineItems: [{ product: { id: 1, variant: { id: "x" } }, quantity: 1 }] }),
      ],
      ["no variant", withPurchase({ lineItems: [{ product: { id: 1 }, quantity: 1 }] })],
      ["lines not array", withPurchase({ lineItems: {} })],
      [
        "too many lines",
        withPurchase({
          lineItems: Array.from({ length: 251 }, () => ({
            product: { id: 1, variant: { id: 2 } },
            quantity: 1,
          })),
        }),
      ],
    ] as const)
      expect(() => verifyShopifyPostPurchaseToken(jwt(data), appSecret, strict), label).toThrow(
        ShopifyTokenError,
      );
  });
  it("drops unparseable optional purchase fields instead of trusting them", () => {
    const claims = verifyShopifyPostPurchaseToken(
      jwt({
        ...strictPayload,
        input_data: {
          ...strictPayload.input_data,
          initialPurchase: {
            referenceId,
            customerId: "not-a-customer",
            destinationCountryCode: "usa",
            totalPriceSet: { shopMoney: { amount: "1e9", currencyCode: "usd" } },
          },
        },
      }),
      appSecret,
      strict,
    );
    // A supplied but unparseable order total stays visibly present (as `{}`) so callers decline on it.
    expect(claims.initialPurchase).toEqual({ referenceId, totalPriceSet: {} });
  });
  it("keeps a supplied but unusable totalPriceSet distinct from an omitted one", () => {
    const parse = (initialPurchase: Record<string, unknown>) =>
      verifyShopifyPostPurchaseToken(
        jwt({
          ...strictPayload,
          input_data: { ...strictPayload.input_data, initialPurchase },
        }),
        appSecret,
        strict,
      ).initialPurchase;
    const priced = {
      product: { id: 10, variant: { id: 20 } },
      quantity: 1,
      totalPriceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } },
    };
    for (const totalPriceSet of [
      {},
      null,
      "bad",
      { shopMoney: { amount: "bad", currencyCode: "USD" } },
      { shopMoney: null, presentmentMoney: { amount: "1", currencyCode: "cad" } },
    ]) {
      const label = JSON.stringify(totalPriceSet);
      const purchase = parse({ referenceId, totalPriceSet, lineItems: [priced] });
      expect(purchase?.totalPriceSet, label).toEqual({});
      expect(purchase && "totalPriceSet" in purchase, label).toBe(true);
      const line = parse({ referenceId, lineItems: [{ ...priced, totalPriceSet }] })
        ?.lineItems?.[0];
      expect(line?.totalPriceSet, label).toEqual({});
    }
    const omitted = parse({ referenceId, lineItems: [{ ...priced, totalPriceSet: undefined }] });
    expect(omitted?.totalPriceSet).toBeUndefined();
    expect(omitted && "totalPriceSet" in omitted).toBe(false);
    expect(omitted?.lineItems?.[0]?.totalPriceSet).toBeUndefined();
  });
});
