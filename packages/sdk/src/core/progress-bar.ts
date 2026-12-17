import type { CartLine, CartLineInput } from "./cart.js";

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

export interface ProgressBarExclusions {
  readonly excludedVariantIds?: readonly string[] | undefined;
  readonly excludedTags?: readonly string[] | undefined;
  readonly giftMarkerAttributeKey?: string | undefined;
}

export interface ProgressBarConfig extends ProgressBarExclusions {
  readonly currencyCode?: string | undefined;
  readonly tiers: readonly ProgressBarTier[];
}

const defaultGiftMarker = "_archway_convert_gift";

function assertGiftMarkerKey(markerKey: string): string {
  if (!markerKey.trim()) throw new RangeError("Expected a nonempty giftMarkerAttributeKey");
  return markerKey;
}

// A paid line can share a gift variant, and a marked gift can outlive its tier.
function isManagedGift(line: CartLine, markerKey: string) {
  return line.attributes?.some(({ key, value }) => key === markerKey && value === "true");
}

function cartSubtotals(
  cartLines: readonly CartLine[],
  {
    excludedVariantIds,
    excludedTags,
    giftMarkerAttributeKey = defaultGiftMarker,
  }: ProgressBarExclusions,
) {
  const markerKey = assertGiftMarkerKey(giftMarkerAttributeKey);
  const variants = new Set(excludedVariantIds);
  const tags = new Set(excludedTags);
  let total = 0;
  let excludedSubtotalCents = 0;
  for (const line of cartLines) {
    const { quantity, unitPriceCents } = line;
    if (!Number.isSafeInteger(quantity) || quantity < 0)
      throw new RangeError("Expected nonnegative integer quantity");
    if (!Number.isSafeInteger(unitPriceCents) || unitPriceCents < 0)
      throw new RangeError("Expected nonnegative integer unitPriceCents");
    const amount = quantity * unitPriceCents;
    total += amount;
    // With nonnegative amounts a safe total also bounds each product and subset.
    if (!Number.isSafeInteger(total))
      throw new RangeError("Cart subtotal exceeds safe integer range");
    if (
      variants.has(line.variantId) ||
      line.tags?.some((tag) => tags.has(tag)) ||
      isManagedGift(line, markerKey)
    )
      excludedSubtotalCents += amount;
  }
  return { eligibleSubtotalCents: total - excludedSubtotalCents, excludedSubtotalCents };
}

export function computeEligibleSubtotalCents(
  cartLines: readonly CartLine[],
  config: ProgressBarExclusions & { readonly tiers?: readonly ProgressBarTier[] | undefined } = {},
): number {
  return cartSubtotals(cartLines, config).eligibleSubtotalCents;
}

export function computeProgressBarStateFromCart(
  config: ProgressBarConfig,
  cartLines: readonly CartLine[],
  cartCurrencyCode?: string,
): ProgressBarState & { eligibleSubtotalCents: number; excludedSubtotalCents: number } {
  const totals = cartSubtotals(cartLines, config);
  return {
    ...computeProgressBarState(config, totals.eligibleSubtotalCents, cartCurrencyCode),
    ...totals,
  };
}

export type FreeGiftMutation =
  | { readonly action: "add"; readonly line: CartLineInput }
  | { readonly action: "remove"; readonly lineIds: readonly string[] }
  | { readonly action: "update_quantity"; readonly lineId: string; readonly quantity: 1 };

export function planFreeGiftMutations(
  state: Pick<ProgressBarState, "unlockedFreeGiftVariantIds" | "currencyMismatch">,
  cartLines: readonly CartLine[],
  {
    giftMarkerAttributeKey = defaultGiftMarker,
  }: { readonly giftMarkerAttributeKey?: string | undefined } = {},
): FreeGiftMutation[] {
  const markerKey = assertGiftMarkerKey(giftMarkerAttributeKey);
  for (const variantId of state.unlockedFreeGiftVariantIds) {
    if (!variantId.trim()) throw new RangeError("Expected a nonempty giftVariantId");
  }
  const missing = new Set(state.currencyMismatch ? [] : state.unlockedFreeGiftVariantIds);
  const mutations: FreeGiftMutation[] = [];
  const lineIds: string[] = [];
  for (const line of cartLines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 0)
      throw new RangeError("Expected nonnegative integer quantity");
    if (!isManagedGift(line, markerKey)) continue;
    // A zero-quantity managed gift line cannot satisfy an unlocked reward; remove it cleanly.
    if (line.quantity === 0 || !missing.delete(line.variantId)) {
      lineIds.push(line.lineId);
    } else if (line.quantity > 1) {
      mutations.push({ action: "update_quantity", lineId: line.lineId, quantity: 1 });
    }
  }
  if (lineIds.length) mutations.push({ action: "remove", lineIds });
  for (const merchandiseId of missing) {
    mutations.push({
      action: "add",
      line: {
        merchandiseId,
        quantity: 1,
        attributes: [{ key: markerKey, value: "true" }],
      },
    });
  }
  return mutations;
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
