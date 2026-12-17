import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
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
  verifyShopifyPostPurchaseToken(input, appSecret, { nowMs, expectedReferenceId: referenceId });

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
    expect(verifyShopifyPostPurchaseToken(result.token, appSecret, { nowMs })).toEqual(expected);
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
});
