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
    { key: "checkout_experiments", value: '{"exp_b":"blue","exp_a":"prior"}' },
  ] as const;
  const attribution = buildCheckoutAttribution(page, undefined, assignment);
  const updated = cartAttributesUpdate("cart", attribution, existing).variables.attributes;
  expect(updated).toEqual([
    unrelated,
    { key: "_archway_lp_key", value: "lp_gift" },
    { key: "_archway_lp_slug", value: "gift-guide" },
    { key: "_archway_exp_id", value: "exp_a" },
    { key: "_archway_exp_variant", value: "control" },
    { key: "checkout_experiments", value: '{"exp_b":"blue","exp_a":"control"}' },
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

it.each(["__proto__", "constructor", "prototype", "has space", "a".repeat(129), ""])(
  "never serializes the unsafe experiment key %j",
  (experimentId) => {
    const result = buildCheckoutAttribution(page, undefined, { ...assignment, experimentId });
    expect(result.checkout_experiments).toEqual({});
    expect(result.attributes.map(({ key }) => key)).toEqual([
      "_archway_lp_key",
      "_archway_lp_slug",
    ]);
  },
);

it.each([
  '{"__proto__":"kept","exp_b":"blue"}',
  '{"constructor":"x"}',
  '{"prototype":"x"}',
  '{"exp b":"blue"}',
  '{"exp_b":"blue\\u0000"}',
  '{"exp_b":"<script>"}',
  JSON.stringify(Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["e" + i, "v"]))),
])("discards an existing experiment map with unsafe or too many entries: %s", (value) => {
  const attribution = buildCheckoutAttribution(page);
  expect(
    mergeCheckoutAttributionAttributes([{ key: "checkout_experiments", value }], attribution),
  ).toEqual(attribution.attributes);
});

it("caps merged experiments at 32, keeping the current assignment", () => {
  const prior = Object.fromEntries(Array.from({ length: 32 }, (_, i) => ["e" + i, "v"]));
  const merged = mergeCheckoutAttributionAttributes(
    [{ key: "checkout_experiments", value: JSON.stringify(prior) }],
    buildCheckoutAttribution(page, undefined, assignment),
  );
  const experiments = JSON.parse(merged.find(({ key }) => key === "checkout_experiments")!.value);
  expect(Object.keys(experiments)).toHaveLength(32);
  expect(experiments).toMatchObject({ exp_a: "control", e0: "v", e30: "v" });
  expect(experiments).not.toHaveProperty("e31");
});

const experimentsOf = (attributes: readonly { key: string; value: string }[]) =>
  JSON.parse(attributes.find(({ key }) => key === "checkout_experiments")!.value) as Record<
    string,
    string
  >;
const withExperiments = (count: number, prefix = "c") => ({
  ...buildCheckoutAttribution(page),
  checkout_experiments: Object.fromEntries(
    Array.from({ length: count }, (_, i) => [prefix + i, "v"]),
  ),
});

it.each([32, 33])(
  "caps %i current assignments at 32 and keeps all of them across a second merge",
  (count) => {
    const prior = Object.fromEntries(Array.from({ length: 5 }, (_, i) => ["old" + i, "v"]));
    const first = mergeCheckoutAttributionAttributes(
      [{ key: "checkout_experiments", value: JSON.stringify(prior) }],
      withExperiments(count),
    );
    const kept = experimentsOf(first);
    expect(Object.keys(kept)).toEqual(Array.from({ length: 32 }, (_, i) => "c" + i));
    const second = mergeCheckoutAttributionAttributes(first, withExperiments(0));
    expect(experimentsOf(second)).toEqual(kept);
    expect(mergeCheckoutAttributionAttributes(second, withExperiments(0))).toEqual(second);
  },
);

it("fills remaining capacity with earlier assignments in their original order", () => {
  const prior = Object.fromEntries(Array.from({ length: 10 }, (_, i) => ["old" + i, "v"]));
  const merged = mergeCheckoutAttributionAttributes(
    [{ key: "checkout_experiments", value: JSON.stringify({ ...prior, c0: "stale" }) }],
    withExperiments(25),
  );
  const experiments = experimentsOf(merged);
  expect(Object.keys(experiments)).toEqual([
    ...Array.from({ length: 7 }, (_, i) => "old" + i),
    ...Array.from({ length: 25 }, (_, i) => "c" + i),
  ]);
  expect(experiments["c0"]).toBe("v");
});

it("serializes earlier assignments before the current one", () => {
  const merged = mergeCheckoutAttributionAttributes(
    [{ key: "checkout_experiments", value: '{"exp_b":"control"}' }],
    { ...buildCheckoutAttribution(page), checkout_experiments: { exp_a: "b" } },
  );
  expect(merged.find(({ key }) => key === "checkout_experiments")!.value).toBe(
    '{"exp_b":"control","exp_a":"b"}',
  );
});

it("keeps the oldest assignments across 33 sequential single-experiment merges", () => {
  let attributes: { key: string; value: string }[] = [];
  for (let i = 0; i <= 32; i++) {
    attributes = mergeCheckoutAttributionAttributes(attributes, {
      ...buildCheckoutAttribution(page),
      checkout_experiments: { ["e" + i]: "v" },
    });
    expect(Object.keys(experimentsOf(attributes)).length).toBeLessThanOrEqual(32);
  }
  expect(Object.keys(experimentsOf(attributes))).toEqual([
    ...Array.from({ length: 31 }, (_, i) => "e" + i),
    "e32",
  ]);
});

const wireKeysOf = (attributes: readonly { key: string; value: string }[]) =>
  [
    ...attributes.find(({ key }) => key === "checkout_experiments")!.value.matchAll(/"([^"]+)":/g),
  ].map(([, key]) => key);

it("keeps chronological order for numeric experiment IDs across 33 descending merges", () => {
  let attributes: { key: string; value: string }[] = [];
  for (let id = 33; id >= 1; id--) {
    attributes = mergeCheckoutAttributionAttributes(attributes, {
      ...buildCheckoutAttribution(page),
      checkout_experiments: { [String(id)]: "v" },
    });
  }
  const expected = [...Array.from({ length: 31 }, (_, i) => String(33 - i)), "1"];
  expect(expected).toHaveLength(32);
  expect(wireKeysOf(attributes)).toEqual(expected);
  const replayed = mergeCheckoutAttributionAttributes(attributes, withExperiments(0));
  expect(wireKeysOf(replayed)).toEqual(expected);
  expect(replayed).toEqual(attributes);
});

it.each(['{"a":"x","a":"y"}', '{"a":"x","\\u0061":"y"}', '{"a":"x",}'])(
  "discards experiment data whose wire entries do not match the parsed map: %s",
  (value) => {
    const attribution = buildCheckoutAttribution(page);
    expect(
      mergeCheckoutAttributionAttributes([{ key: "checkout_experiments", value }], attribution),
    ).toEqual(attribution.attributes);
  },
);

it.each([
  [{ variantId: "v1", sellingPlanId: "plan\n" }],
  [{ variantId: "v1", sellingPlanId: "plan\u202e" }],
  [{ variantId: "v1", customAttributes: [{ key: "gift\u0000", value: "yes" }] }],
  [{ variantId: "v1", customAttributes: [{ key: "gift", value: "line\u2028break" }] }],
])("refuses control characters in cart line input %#", (offer) => {
  expect(() => cartLinesAdd("cart", [{ offer }])).toThrow(/control characters/);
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
