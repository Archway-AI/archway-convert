import { it, expect } from "vitest";
import {
  buildCheckoutAttribution,
  cartAttributesUpdate,
  cartLinesAdd,
  mergeCheckoutAttributionAttributes,
} from "../src/attribution.ts";

const page = {
  key: "lp_gift",
  slug: "gift-guide",
  targeting: { utmSources: ["social"], utmCampaigns: ["winter"] },
};
const assignment = {
  assigned: true,
  experimentId: "exp_a",
  variantKey: "control",
  bucket: 12,
  exposureHash: "private",
  isHoldout: true,
} as const;
it("hands off a holdout to the order webhook without private or unrelated fields", () => {
  const result = buildCheckoutAttribution(
    page,
    { utm_source: "social", utm_campaign: "winter", utm_term: "private" },
    assignment,
  );
  expect(result.checkout_experiments).toEqual({ exp_a: "control" });
  const payload = cartAttributesUpdate("cart", result);
  expect(payload.query).toContain("cartAttributesUpdate(cartId: $cartId, attributes: $attributes)");
  expect(payload.variables).toEqual({
    cartId: "cart",
    attributes: [
      { key: "_archway_lp_key", value: "lp_gift" },
      { key: "_archway_lp_slug", value: "gift-guide" },
      { key: "_archway_exp_id", value: "exp_a" },
      { key: "_archway_exp_variant", value: "control" },
      { key: "_archway_utm_source", value: "social" },
      { key: "_archway_utm_campaign", value: "winter" },
      { key: "checkout_experiments", value: '{"exp_a":"control"}' },
    ],
  });
});
it("omits untrusted UTM values and inactive experiments", () => {
  const result = buildCheckoutAttribution(
    page,
    { utm_source: "unknown-id", utm_campaign: "name@example.org" },
    { assigned: false, experimentId: "exp_a", status: "paused", reason: "experiment_not_running" },
  );
  expect(result.checkout_experiments).toEqual({});
  expect(result.attributes.map((a) => a.key)).toEqual(["_archway_lp_key", "_archway_lp_slug"]);
});
it("adds only selected merchandise, plan, quantity and line attributes", () => {
  const attributes = [{ key: "wrap", value: "yes" }];
  const selected = {
    variantId: "v1",
    sellingPlanId: "plan",
    badge: "promo",
    customAttributes: attributes,
  };
  const payload = cartLinesAdd("cart", [
    { offer: selected, quantity: 2 },
    { offer: { variantId: "v2" } },
  ]);
  expect(payload.query).toContain("cartLinesAdd(cartId: $cartId, lines: $lines)");
  expect(payload.variables).toEqual({
    cartId: "cart",
    lines: [
      { merchandiseId: "v1", sellingPlanId: "plan", quantity: 2, attributes },
      { merchandiseId: "v2", quantity: 1 },
    ],
  });
  expect(() => cartLinesAdd("cart", [{ offer: selected, quantity: 0 }])).toThrow(RangeError);
});

it("preserves other cart data and replaces stale landing attribution and repeated assignments", () => {
  const unrelated = { key: "_archway_other", value: "  intact  " };
  const existing = [
    unrelated,
    { key: "_archway_lp_slug", value: "old" },
    { key: "_archway_utm_campaign", value: "winter" },
    { key: "_archway_exp_old", value: "discard" },
    { key: "checkout_experiments", value: '{"exp_b":"blue","exp_a":"prior","__proto__":"kept"}' },
  ] as const;
  const attribution = buildCheckoutAttribution(page, undefined, assignment);
  const updated = cartAttributesUpdate("cart", attribution, existing).variables.attributes;
  expect(updated).toEqual([
    unrelated,
    { key: "_archway_lp_key", value: "lp_gift" },
    { key: "_archway_lp_slug", value: "gift-guide" },
    { key: "_archway_exp_id", value: "exp_a" },
    { key: "_archway_exp_variant", value: "control" },
    { key: "checkout_experiments", value: '{"exp_b":"blue","exp_a":"control","__proto__":"kept"}' },
  ]);
  expect(mergeCheckoutAttributionAttributes(updated, attribution)).toEqual(updated);
});

it("carries forward valid experiment data even without a new assignment", () => {
  const attribution = buildCheckoutAttribution(page);
  const prior = { key: "checkout_experiments", value: '{"existing":"blue"}' };
  expect(mergeCheckoutAttributionAttributes([prior], attribution)).toEqual([
    ...attribution.attributes,
    prior,
  ]);
});

it.each(["{", "null", '"text"', '["a"]', '{"valid":"a","invalid":1}', "{}"])(
  "discards invalid or empty experiment data %s",
  (value) => {
    const attribution = buildCheckoutAttribution(page);
    expect(
      mergeCheckoutAttributionAttributes([{ key: "checkout_experiments", value }], attribution),
    ).toEqual(attribution.attributes);
  },
);

it("serializes a reserved experiment key as ordinary data", () => {
  const result = buildCheckoutAttribution(page, undefined, {
    ...assignment,
    experimentId: "__proto__",
  });
  expect(result.attributes).toContainEqual({
    key: "checkout_experiments",
    value: '{"__proto__":"control"}',
  });
});

it("rejects blank cart and variant IDs", () => {
  expect(() => cartAttributesUpdate(" ", buildCheckoutAttribution(page))).toThrow(/cartId/);
  expect(() => cartLinesAdd(" ", [{ offer: { variantId: "v1" } }])).toThrow(/cartId/);
  expect(() => cartLinesAdd("cart", [{ offer: { variantId: "\t" } }])).toThrow(/variantId/);
});

it("requests mutation error codes and line warnings", () => {
  const update = cartAttributesUpdate("cart", buildCheckoutAttribution(page));
  const add = cartLinesAdd("cart", [{ offer: { variantId: "v1" } }]);
  expect(update.query).toContain("userErrors { code field message }");
  expect(add.query).toContain("userErrors { code field message }");
  expect(add.query).toContain("warnings { code message target }");
});

it("copies populated line attributes and omits empty lists", () => {
  const customAttributes = [{ key: "wrap", value: "yes" }];
  const { lines } = cartLinesAdd("cart", [
    { offer: { variantId: "v1", customAttributes } },
    { offer: { variantId: "v2", customAttributes: [] } },
  ]).variables;
  customAttributes.pop();
  expect(lines[0]?.attributes).toEqual([{ key: "wrap", value: "yes" }]);
  expect(lines[1]).not.toHaveProperty("attributes");
});
