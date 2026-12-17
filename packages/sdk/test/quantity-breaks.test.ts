import { it, expect } from "vitest";
import { evaluateBundleBuilder, evaluateQuantityBreaks } from "../src/core/quantity-breaks.js";

const input = { variantId: "main", unitPriceCents: 105 };
const config = {
  tiers: [
    { minQuantity: 5, reward: { type: "fixed_unit_price_cents", cents: 70 } },
    { minQuantity: 2, reward: { type: "percent_off", percent: 10 }, defaultSelected: true },
    { minQuantity: 4, reward: { type: "fixed_cents_off", cents: 20 } },
  ],
  addons: [{ variantId: "wrap", label: "Wrap", unitPriceCents: 50 }],
} as const;

it("rounds each unit half up and uses the highest eligible threshold", () => {
  expect(evaluateQuantityBreaks(config, input)).toMatchObject({
    quantity: 2,
    unitPriceCents: 95,
    totalCents: 190,
    compareAtTotalCents: 210,
    savingsCents: 20,
    savingsPercent: 9.52,
  });
  for (const [quantity, price] of [
    [1, 105],
    [3, 95],
    [4, 85],
    [6, 70],
  ] as const)
    expect(evaluateQuantityBreaks(config, { ...input, quantity }).unitPriceCents).toBe(price);
  expect(
    evaluateQuantityBreaks(config, { ...input, unitPriceCents: 0, quantity: 4 }),
  ).toMatchObject({ totalCents: 0, savingsPercent: 0 });
});

it("adds one subscription and the checked extras together with inherited attributes", () => {
  const attributes = [{ key: "ref", value: "key" }];
  const line = { ...input, attributes, quantity: 1, lineId: "a", productId: "p" };
  const state = evaluateQuantityBreaks(
    { ...config, attributeBinding: { mode: "inherit_from_cart", requiredKeys: ["ref"] } },
    {
      ...input,
      cart: { lines: [line] },
      sellingPlanId: "month",
      checkedAddonVariantIds: ["wrap", "wrap"],
    },
  );
  expect(state).toMatchObject({ totalCents: 240, compareAtTotalCents: 260, savingsCents: 20 });
  expect(state.cartLinesToAdd).toEqual([
    { merchandiseId: "main", quantity: 2, attributes, sellingPlanId: "month" },
    { merchandiseId: "wrap", quantity: 1, attributes: [] },
  ]);
});

it("returns no partial cart when configuration is absent or required", () => {
  const options = { ...input, checkedAddonVariantIds: ["wrap"] };
  expect(
    evaluateQuantityBreaks(
      { ...config, attributeBinding: { mode: "inherit_from_cart", requiredKeys: ["ref"] } },
      options,
    ),
  ).toMatchObject({ action: { kind: "hidden" }, cartLinesToAdd: [] });
  expect(
    evaluateQuantityBreaks(
      {
        ...config,
        bundleKey: "pack",
        attributeBinding: { mode: "requires_configuration", configuratorFlowKey: "setup" },
      },
      options,
    ),
  ).toMatchObject({
    action: { kind: "launch_configurator", intent: { quantity: 2, bundleKey: "pack" } },
    cartLinesToAdd: [],
  });
});

it("rejects fractional cents, unsafe totals and ambiguous thresholds", () => {
  for (const unitPriceCents of [0.1, -1, NaN, Number.MAX_SAFE_INTEGER])
    expect(() => evaluateQuantityBreaks(config, { ...input, unitPriceCents })).toThrow(RangeError);
  expect(() =>
    evaluateQuantityBreaks({ tiers: [...config.tiers, ...config.tiers] }, input),
  ).toThrow(RangeError);
  expect(() => evaluateQuantityBreaks(config, { ...input, quantity: 0 })).toThrow(RangeError);
});

const box = {
  bundleKey: "pack",
  slots: [
    { key: "base", min: 1, max: 1 },
    { key: "extra", max: 3 },
  ],
  tiers: [
    { minQuantity: 2, reward: { type: "fixed_cents_off", cents: 5 } },
    { minQuantity: 4, reward: { type: "percent_off", percent: 20 } },
  ],
} as const;
const base = { ...input, quantity: 1, slotKey: "base" };
const extra = { variantId: "b", unitPriceCents: 100, slotKey: "extra", quantity: 1 };
it("tracks slot limits, remaining items and unlocked savings between box sizes", () => {
  expect(evaluateBundleBuilder(box, [base])).toMatchObject({
    remainingSlots: 1,
    readyToAdd: false,
    cartLinesToAdd: [],
  });
  expect(evaluateBundleBuilder(box, [base, extra])).toMatchObject({
    readyToAdd: true,
    savingsCents: 10,
  });
  expect(evaluateBundleBuilder(box, [base, extra, extra])).toMatchObject({
    remainingSlots: 1,
    readyToAdd: false,
    savingsCents: 15,
  });
  expect(evaluateBundleBuilder(box, [base, extra, extra, extra])).toMatchObject({
    readyToAdd: true,
    savingsCents: 81,
  });
  for (const items of [
    [base, base],
    [extra, extra],
    [base, { ...extra, slotKey: "unknown" }],
    [base, { ...extra, quantity: 4 }],
  ])
    expect(evaluateBundleBuilder(box, items).cartLinesToAdd).toEqual([]);
});
it("protects grouping keys while retaining other attributes", () => {
  const items = [
    {
      ...base,
      attributes: [
        { key: "_bundle_key", value: "old" },
        { key: "ref", value: "a" },
      ],
    },
  ];
  const result = evaluateBundleBuilder({ bundleKey: "pack", requiredCount: 1 }, items);
  expect(result.cartLinesToAdd[0]?.attributes).toEqual([
    { key: "ref", value: "a" },
    { key: "_bundle_key", value: "pack" },
    { key: "_bundle_slot", value: "base" },
  ]);
});
