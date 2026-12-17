import { expect, it } from "vitest";
import type { CartLine } from "../src/core/cart.js";
import {
  computeEligibleSubtotalCents,
  computeProgressBarState,
  computeProgressBarStateFromCart,
  formatMoneyCents,
  planFreeGiftMutations,
  type FreeGiftMutation,
  type ProgressBarConfig,
} from "../src/core/progress-bar.js";

const gift = { thresholdCents: 3000, rewardType: "free_gift", giftVariantId: "gift" } as const;
const shipping = { thresholdCents: 1000, rewardType: "free_shipping" } as const;
const percent = {
  thresholdCents: 2000,
  rewardType: "percent_discount",
  discountPercent: 10,
} as const;
const fixed = { thresholdCents: 4000, rewardType: "fixed_discount", discountCents: 300 } as const;
const config: ProgressBarConfig = { tiers: [gift, shipping, fixed, percent] };

it("orders milestones without changing the profile and unlocks at exact thresholds", () => {
  expect(computeProgressBarState(config, 3000)).toMatchObject({
    unlockedTiers: [shipping, percent, gift],
    nextTier: fixed,
    remainingCents: 1000,
    overallProgressPercent: 75,
    isComplete: false,
    unlockedFreeGiftVariantIds: ["gift"],
  });
  expect(config.tiers[0]).toBe(gift);
});

it("keeps the last cent locked until the gift threshold", () => {
  expect(computeProgressBarState(config, 2999)).toMatchObject({
    nextTier: gift,
    remainingCents: 1,
    unlockedFreeGiftVariantIds: [],
  });
});

it("bounds progress below zero and above the last threshold", () => {
  expect(computeProgressBarState(config, -100)).toMatchObject({
    overallProgressPercent: 0,
    remainingCents: 1000,
    unlockedTiers: [],
  });
  expect(computeProgressBarState(config, 5000)).toMatchObject({
    overallProgressPercent: 100,
    remainingCents: 0,
    nextTier: null,
    isComplete: true,
    unlockedTiers: [shipping, percent, gift, fixed],
  });
});

it("has no pending reward or progress for an empty profile", () => {
  expect(computeProgressBarState({ tiers: [] }, 100)).toMatchObject({
    nextTier: null,
    remainingCents: 0,
    overallProgressPercent: 0,
    isComplete: false,
  });
});

it("formats integer minor units in the requested currency and locale", () => {
  expect(formatMoneyCents(101, "USD", "en-US")).toBe("$1.01");
  expect(formatMoneyCents(1250, "JPY", "en-US")).toBe("¥1,250");
});

it("rejects fractional cents before computing remaining spend", () => {
  expect(() => computeProgressBarState(config, 999.5)).toThrow(RangeError);
});
it("rejects nonpositive or fractional milestone thresholds and fractional currency units", () => {
  for (const thresholdCents of [-100, 1.5]) {
    expect(() => computeProgressBarState({ tiers: [{ ...shipping, thresholdCents }] }, 0)).toThrow(
      RangeError,
    );
  }
  expect(() => formatMoneyCents(123.5, "USD")).toThrow(RangeError);
});

it("disables rewards for mismatched currencies and ignores currency case", () => {
  const usd = { ...config, currencyCode: "USD" };
  expect(computeProgressBarState(usd, 5000, "CAD")).toMatchObject({
    currencyMismatch: true,
    unlockedTiers: [],
    nextTier: null,
    remainingCents: 0,
    overallProgressPercent: 0,
    isComplete: false,
    unlockedFreeGiftVariantIds: [],
  });
  expect(computeProgressBarState(usd, 5000, "usd")).toMatchObject({
    currencyMismatch: false,
    isComplete: true,
  });
  expect(computeProgressBarState(config, 5000, "CAD").isComplete).toBe(true);
});

it("unlocks tied tiers together in input order and grants each gift once", () => {
  const tied = { ...percent, thresholdCents: gift.thresholdCents };
  expect(computeProgressBarState({ tiers: [fixed, gift, tied, gift] }, 3000)).toMatchObject({
    unlockedTiers: [gift, tied, gift],
    nextTier: fixed,
    remainingCents: 1000,
    unlockedFreeGiftVariantIds: ["gift"],
  });
});

it("rejects invalid reward details even before a tier unlocks", () => {
  for (const tier of [
    { ...gift, giftVariantId: " " },
    ...[NaN, -1, 101].map((discountPercent) => ({ ...percent, discountPercent })),
    ...[0, -1, 1.5].map((discountCents) => ({ ...fixed, discountCents })),
  ]) {
    expect(() => computeProgressBarState({ tiers: [tier] }, 0)).toThrow(RangeError);
  }
});

it("formats negative zero without a minus sign", () => {
  expect(formatMoneyCents(-0, "USD", "en-US")).toBe("$0.00");
});

const paid: CartLine = {
  lineId: "paid",
  variantId: "gift",
  productId: "product",
  unitPriceCents: 1000,
  quantity: 1,
};
const marker = { key: "_archway_convert_gift", value: "true" };
const managed = { ...paid, lineId: "managed", attributes: [marker] };

it("excludes exact tags, variants and marked gifts once while counting paid gift SKUs", () => {
  const lines = [
    { ...paid, tags: ["Wrap"], quantity: 2 },
    { ...paid, lineId: "a", variantId: "protection" },
    { ...paid, lineId: "b", tags: ["extra", "wrap"] },
    { ...managed, tags: ["wrap"] },
    { ...managed, lineId: "old", variantId: "retired" },
  ];
  const rules = { ...config, excludedVariantIds: ["protection"], excludedTags: ["wrap"] };
  expect(computeEligibleSubtotalCents(lines, rules)).toBe(2000);
  expect(computeProgressBarStateFromCart(rules, lines)).toMatchObject({
    eligibleSubtotalCents: 2000,
    excludedSubtotalCents: 4000,
    nextTier: gift,
    unlockedFreeGiftVariantIds: [],
  });
});

it("validates even excluded amounts, products and sums as safe nonnegative integers", () => {
  for (const value of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => computeEligibleSubtotalCents([{ ...managed, quantity: value }])).toThrow(
      RangeError,
    );
    expect(() => computeEligibleSubtotalCents([{ ...paid, unitPriceCents: value }])).toThrow(
      RangeError,
    );
  }
  const max = { ...paid, unitPriceCents: Number.MAX_SAFE_INTEGER };
  expect(() => computeEligibleSubtotalCents([{ ...max, quantity: 2 }])).toThrow(RangeError);
  expect(() => computeEligibleSubtotalCents([max, { ...paid, lineId: "extra" }])).toThrow(
    RangeError,
  );
  expect(computeEligibleSubtotalCents([{ ...max, quantity: 0 }])).toBe(0);
});

function plan(cart: CartLine[]) {
  return planFreeGiftMutations(computeProgressBarStateFromCart(config, cart), cart);
}

function reconcile(lines: CartLine[], expected: FreeGiftMutation[]) {
  const mutations = plan(lines);
  expect(mutations).toEqual(expected);
  for (const mutation of mutations) {
    switch (mutation.action) {
      case "add":
        lines = [
          ...lines,
          {
            ...managed,
            variantId: mutation.line.merchandiseId,
            attributes: mutation.line.attributes,
            quantity: mutation.line.quantity,
          },
        ];
        break;
      case "remove":
        lines = lines.filter((line) => !mutation.lineIds.includes(line.lineId));
        break;
      case "update_quantity":
        lines = lines.map((line) =>
          line.lineId === mutation.lineId ? { ...line, quantity: mutation.quantity } : line,
        );
        break;
    }
  }
  expect(plan(lines)).toEqual([]);
  return lines;
}

it("converges after adding, clamping, deduplicating and revoking a gift beside the paid SKU", () => {
  const purchased = { ...paid, quantity: 2 };
  reconcile([purchased], []);
  const anchor = { ...paid, lineId: "anchor", variantId: "anchor" };
  const unlocked = reconcile(
    [purchased, anchor],
    [{ action: "add", line: { merchandiseId: "gift", quantity: 1, attributes: [marker] } }],
  );
  expect(computeProgressBarStateFromCart(config, unlocked).nextTier).toEqual(fixed);
  const corrected = reconcile(
    [
      ...unlocked.map((line) => (line.lineId === "managed" ? { ...line, quantity: 3 } : line)),
      { ...managed, lineId: "duplicate" },
      { ...managed, lineId: "old", variantId: "old" },
    ],
    [
      { action: "update_quantity", lineId: "managed", quantity: 1 },
      { action: "remove", lineIds: ["duplicate", "old"] },
    ],
  );
  expect(corrected).toEqual(unlocked);
  expect(
    reconcile(
      corrected.filter((line) => line !== anchor),
      [{ action: "remove", lineIds: ["managed"] }],
    ),
  ).toEqual([purchased]);
});

it("uses a custom marker exclusively and revokes managed gifts on currency mismatch", () => {
  const custom = { key: "reward", value: "true" };
  const rules = { ...config, currencyCode: "USD", giftMarkerAttributeKey: custom.key };
  const lines = [managed, { ...paid, attributes: [{ ...custom, value: "false" }] }];
  const state = { currencyMismatch: false, unlockedFreeGiftVariantIds: ["gift", "gift"] };
  expect(planFreeGiftMutations(state, lines, rules)).toEqual([
    { action: "add", line: { merchandiseId: "gift", quantity: 1, attributes: [custom] } },
  ]);
  const cart = [...lines, { ...paid, lineId: "custom", attributes: [custom] }];
  expect(computeEligibleSubtotalCents(cart, rules)).toBe(2000);
  expect(planFreeGiftMutations(state, cart, rules)).toEqual([]);
  const mismatch = computeProgressBarStateFromCart(rules, cart, "CAD");
  expect(mismatch.currencyMismatch).toBe(true);
  expect(
    planFreeGiftMutations({ ...state, currencyMismatch: mismatch.currencyMismatch }, cart, rules),
  ).toEqual([{ action: "remove", lineIds: ["custom"] }]);
});

it("rejects blank marker keys, blank unlocked gift ids, and invalid or zero-qty managed gifts", () => {
  expect(() => computeEligibleSubtotalCents([paid], { giftMarkerAttributeKey: "  " })).toThrow(
    RangeError,
  );
  expect(() =>
    planFreeGiftMutations(
      { currencyMismatch: false, unlockedFreeGiftVariantIds: ["gift"] },
      [paid],
      { giftMarkerAttributeKey: "" },
    ),
  ).toThrow(RangeError);
  expect(() =>
    planFreeGiftMutations({ currencyMismatch: false, unlockedFreeGiftVariantIds: ["  "] }, [paid]),
  ).toThrow(RangeError);
  expect(() =>
    planFreeGiftMutations({ currencyMismatch: false, unlockedFreeGiftVariantIds: ["gift"] }, [
      { ...managed, quantity: -1 },
    ]),
  ).toThrow(RangeError);
  expect(
    planFreeGiftMutations({ currencyMismatch: false, unlockedFreeGiftVariantIds: ["gift"] }, [
      { ...managed, lineId: "zero", quantity: 0 },
      { ...managed, lineId: "valid", quantity: 1 },
    ]),
  ).toEqual([{ action: "remove", lineIds: ["zero"] }]);
  expect(
    planFreeGiftMutations({ currencyMismatch: false, unlockedFreeGiftVariantIds: ["gift"] }, [
      { ...managed, lineId: "zero", quantity: 0 },
    ]),
  ).toEqual([
    { action: "remove", lineIds: ["zero"] },
    { action: "add", line: { merchandiseId: "gift", quantity: 1, attributes: [marker] } },
  ]);
});

it("counts eligible units across lines and reconciles gifts without counting them toward tiers", () => {
  const rules = {
    mode: "quantity",
    variant: "segments",
    excludedVariantIds: ["wrap"],
    excludedTags: ["extra"],
    tiers: [
      { thresholdQuantity: 4, rewardType: "free_shipping", discountCode: "SHIP" },
      {
        thresholdQuantity: 2,
        rewardType: "free_gift",
        giftVariantId: "gift",
        discountCode: "PAIR",
      },
      {
        thresholdQuantity: 2,
        rewardType: "percent_discount",
        discountPercent: 5,
        discountCode: "PAIR",
      },
    ],
  } as const satisfies ProgressBarConfig;
  const lines = [
    { ...paid, quantity: 2, unitPriceCents: 0 },
    { ...paid, lineId: "w", variantId: "wrap" },
    { ...paid, lineId: "e", tags: ["extra"], quantity: 3 },
  ];
  const state = computeProgressBarStateFromCart(rules, lines);
  expect(state).toMatchObject({
    mode: "quantity",
    variant: "segments",
    eligibleQuantity: 2,
    excludedQuantity: 4,
    eligibleSubtotalCents: 0,
    excludedSubtotalCents: 4000,
    remainingCents: 0,
    remainingQuantity: 2,
    overallProgressPercent: 50,
    unlockedCodes: ["PAIR"],
  });
  expect(planFreeGiftMutations(state, lines)).toEqual([
    { action: "add", line: { merchandiseId: "gift", quantity: 1, attributes: [marker] } },
  ]);
  const after = computeProgressBarStateFromCart(rules, [...lines, managed]);
  expect(after.remainingQuantity).toBe(2);
  expect(planFreeGiftMutations(after, [...lines, managed])).toEqual([]);
  expect(computeProgressBarState(rules, 4).unlockedCodes).toEqual(["PAIR", "SHIP"]);
  expect(computeProgressBarStateFromCart(rules, [paid, managed])).toMatchObject({
    unlockedCodes: [],
    unlockedFreeGiftVariantIds: [],
  });
});

it("defaults to a spend rail and clears preview codes when currency mismatches", () => {
  const rules = { currencyCode: "USD", tiers: [{ ...shipping, discountCode: "SHIP" }] };
  expect(computeProgressBarState(rules, 1000)).toMatchObject({
    mode: "spend",
    variant: "rail",
    unlockedCodes: ["SHIP"],
    remainingQuantity: 0,
  });
  expect(computeProgressBarState(rules, 1000, "EUR").unlockedCodes).toEqual([]);
});

it("rejects fractional thresholds and overflowing unit totals even on free items", () => {
  const free = { ...paid, unitPriceCents: 0 };
  expect(() =>
    computeProgressBarStateFromCart({ mode: "quantity", tiers: [] }, [
      { ...free, quantity: Number.MAX_SAFE_INTEGER },
      free,
    ]),
  ).toThrow(RangeError);
  expect(() =>
    computeProgressBarState(
      {
        mode: "quantity",
        tiers: [{ rewardType: "free_shipping", thresholdQuantity: 1.5 }],
      },
      1,
    ),
  ).toThrow(RangeError);
});

it("preserves the last minor unit at the safe integer limit", () => {
  expect(formatMoneyCents(Number.MAX_SAFE_INTEGER, "USD", "en-US")).toBe("$90,071,992,547,409.91");
});
