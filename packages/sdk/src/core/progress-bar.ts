import type { CartLine, CartLineInput } from "./cart.js";

type ProgressReward = {
  readonly discountCode?: string | undefined;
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

export type ProgressBarTier = ProgressReward & {
  readonly thresholdCents: number;
  readonly thresholdQuantity?: never;
};
export type QuantityProgressBarTier = ProgressReward & {
  readonly thresholdQuantity: number;
  readonly thresholdCents?: never;
};
type Tier = ProgressBarTier | QuantityProgressBarTier;
export type ProgressBarVariant = "rail" | "stepper" | "segments" | "ring";

export type ProgressBarConfig = ProgressBarExclusions & {
  readonly currencyCode?: string | undefined;
  readonly variant?: ProgressBarVariant | undefined;
} & (
    | { readonly mode?: "spend" | undefined; readonly tiers: readonly ProgressBarTier[] }
    | { readonly mode: "quantity"; readonly tiers: readonly QuantityProgressBarTier[] }
  );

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
  let totalQuantity = 0;
  let excludedQuantity = 0;
  let excludedSubtotalCents = 0;
  for (const line of cartLines) {
    const { quantity, unitPriceCents } = line;
    if (!Number.isSafeInteger(quantity) || quantity < 0)
      throw new RangeError("Expected nonnegative integer quantity");
    if (!Number.isSafeInteger(unitPriceCents) || unitPriceCents < 0)
      throw new RangeError("Expected nonnegative integer unitPriceCents");
    const amount = quantity * unitPriceCents;
    total += amount;
    totalQuantity += quantity;
    if (!Number.isSafeInteger(totalQuantity))
      throw new RangeError("Cart quantity exceeds safe integer range");
    // With nonnegative amounts a safe total also bounds each product and subset.
    if (!Number.isSafeInteger(total))
      throw new RangeError("Cart subtotal exceeds safe integer range");
    if (
      variants.has(line.variantId) ||
      line.tags?.some((tag) => tags.has(tag)) ||
      isManagedGift(line, markerKey)
    ) {
      excludedSubtotalCents += amount;
      excludedQuantity += quantity;
    }
  }
  return {
    eligibleQuantity: totalQuantity - excludedQuantity,
    excludedQuantity,
    eligibleSubtotalCents: total - excludedSubtotalCents,
    excludedSubtotalCents,
  };
}

export function computeEligibleSubtotalCents(
  cartLines: readonly CartLine[],
  config: ProgressBarExclusions & { readonly tiers?: readonly Tier[] | undefined } = {},
): number {
  return cartSubtotals(cartLines, config).eligibleSubtotalCents;
}

export function computeProgressBarStateFromCart(
  config: ProgressBarConfig,
  cartLines: readonly CartLine[],
  cartCurrencyCode?: string,
): ProgressBarState & ReturnType<typeof cartSubtotals> {
  const totals = cartSubtotals(cartLines, config);
  return {
    ...computeProgressBarState(
      config,
      config.mode === "quantity" ? totals.eligibleQuantity : totals.eligibleSubtotalCents,
      cartCurrencyCode,
    ),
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
  mode: "spend" | "quantity";
  variant: ProgressBarVariant;
  unlockedCodes: string[];
  remainingQuantity: number;
  tiers: Tier[];
  currencyMismatch: boolean;
  unlockedTiers: Tier[];
  nextTier: Tier | null;
  remainingCents: number;
  overallProgressPercent: number;
  isComplete: boolean;
  unlockedFreeGiftVariantIds: string[];
}

function threshold(tier: Tier): number {
  return tier.thresholdQuantity ?? tier.thresholdCents;
}

/** Progress is the eligible item count in quantity mode, otherwise spend in minor units. */
export function computeProgressBarState(
  config: ProgressBarConfig,
  progress: number,
  cartCurrencyCode?: string | undefined,
): ProgressBarState {
  const { mode = "spend", variant = "rail" } = config;
  if (!Number.isSafeInteger(progress)) throw new RangeError("Expected integer progress");
  for (const tier of config.tiers) {
    const target = threshold(tier);
    const isQuantity = tier.thresholdQuantity !== undefined;
    if (isQuantity !== (mode === "quantity") || !Number.isSafeInteger(target) || target <= 0)
      throw new RangeError("Expected positive integer threshold for " + mode);
    if (tier.discountCode !== undefined && !tier.discountCode.trim())
      throw new RangeError("Expected a nonempty discountCode");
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
  const value = Math.max(0, progress);
  const tiers = config.tiers.toSorted((a, b) => threshold(a) - threshold(b));
  const currencyMismatch = Boolean(
    config.currencyCode &&
    cartCurrencyCode &&
    config.currencyCode.toUpperCase() !== cartCurrencyCode.toUpperCase(),
  );
  const last = tiers.at(-1);
  const unlockedTiers = currencyMismatch ? [] : tiers.filter((tier) => threshold(tier) <= value);
  const nextTier = currencyMismatch ? null : (tiers[unlockedTiers.length] ?? null);
  const remaining = nextTier ? threshold(nextTier) - value : 0;
  return {
    mode,
    variant,
    tiers,
    currencyMismatch,
    unlockedTiers,
    nextTier,
    remainingCents: mode === "spend" ? remaining : 0,
    remainingQuantity: mode === "quantity" ? remaining : 0,
    overallProgressPercent:
      !currencyMismatch && last ? Math.min(100, (100 * value) / threshold(last)) : 0,
    isComplete: !currencyMismatch && tiers.length > 0 && !nextTier,
    unlockedCodes: [
      ...new Set(unlockedTiers.flatMap((tier) => (tier.discountCode ? [tier.discountCode] : []))),
    ],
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
  return formatter.format(`${cents}e-${digits}` as `${number}`);
}
