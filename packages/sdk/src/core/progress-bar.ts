export type ProgressBarTier = {
  readonly thresholdCents: number;
  readonly label?: string | undefined;
  readonly completedLabel?: string | undefined;
} & (
  | { readonly rewardType: "free_shipping" }
  | { readonly rewardType: "free_gift"; readonly giftVariantId: string }
  | { readonly rewardType: "percent_discount"; readonly discountPercent: number }
  | { readonly rewardType: "fixed_discount"; readonly discountCents: number }
);

export interface ProgressBarConfig {
  readonly currencyCode?: string | undefined;
  readonly tiers: readonly ProgressBarTier[];
}

export interface ProgressBarState {
  tiers: ProgressBarTier[];
  currencyMismatch: boolean;
  unlockedTiers: ProgressBarTier[];
  nextTier: ProgressBarTier | null;
  remainingCents: number;
  overallProgressPercent: number;
  isComplete: boolean;
  unlockedFreeGiftVariantIds: string[];
}

export function computeProgressBarState(
  config: ProgressBarConfig,
  subtotalCents: number,
  cartCurrencyCode?: string | undefined,
): ProgressBarState {
  if (!Number.isSafeInteger(subtotalCents)) throw new RangeError("Expected integer subtotalCents");
  for (const tier of config.tiers) {
    const { thresholdCents } = tier;
    if (!Number.isSafeInteger(thresholdCents) || thresholdCents <= 0)
      throw new RangeError("Expected positive integer thresholdCents");
    if (tier.rewardType === "free_gift" && !tier.giftVariantId.trim())
      throw new RangeError("Expected a nonempty giftVariantId");
    if (
      tier.rewardType === "percent_discount" &&
      (!Number.isFinite(tier.discountPercent) ||
        tier.discountPercent < 0 ||
        tier.discountPercent > 100)
    )
      throw new RangeError("Expected discountPercent from 0 to 100");
    if (
      tier.rewardType === "fixed_discount" &&
      (!Number.isSafeInteger(tier.discountCents) || tier.discountCents <= 0)
    )
      throw new RangeError("Expected positive integer discountCents");
  }
  const subtotal = Math.max(0, subtotalCents);
  const tiers = config.tiers.toSorted((a, b) => a.thresholdCents - b.thresholdCents);
  if (
    config.currencyCode &&
    cartCurrencyCode &&
    config.currencyCode.toUpperCase() !== cartCurrencyCode.toUpperCase()
  ) {
    return {
      tiers,
      currencyMismatch: true,
      unlockedTiers: [],
      nextTier: null,
      remainingCents: 0,
      overallProgressPercent: 0,
      isComplete: false,
      unlockedFreeGiftVariantIds: [],
    };
  }
  const goal = tiers.at(-1)?.thresholdCents;
  const unlockedTiers = tiers.filter((tier) => tier.thresholdCents <= subtotal);
  const nextTier = tiers[unlockedTiers.length] ?? null;
  return {
    tiers,
    currencyMismatch: false,
    unlockedTiers,
    nextTier,
    remainingCents: nextTier ? nextTier.thresholdCents - subtotal : 0,
    overallProgressPercent: goal ? Math.min(100, (100 * subtotal) / goal) : 0,
    isComplete: tiers.length > 0 && !nextTier,
    unlockedFreeGiftVariantIds: [
      ...new Set(
        unlockedTiers.flatMap((tier) =>
          tier.rewardType === "free_gift" ? [tier.giftVariantId] : [],
        ),
      ),
    ],
  };
}

export function formatMoneyCents(cents: number, currencyCode: string, locale?: string) {
  if (!Number.isSafeInteger(cents)) throw new RangeError("Expected integer cents");
  const formatter = new Intl.NumberFormat(locale, { style: "currency", currency: currencyCode });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  return formatter.format(cents === 0 ? 0 : cents / 10 ** digits);
}
