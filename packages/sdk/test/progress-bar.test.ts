import { expect, it } from "vitest";
import {
  computeProgressBarState,
  formatMoneyCents,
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
