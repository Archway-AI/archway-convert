import { applyBasisPoints } from "./money.js";
import type { CartLine } from "./cart.js";
import { computeEligibleSubtotalCents, type ProgressBarExclusions } from "./progress-bar.js";

export interface AddonPricingConfig extends ProgressBarExclusions {
  readonly pricingMode?: "fixed" | "percent_of_eligible_subtotal" | "subtotal_tiers" | undefined;
  /** Fixed price or fallback below the lowest subtotal tier. Defaults to zero. */
  readonly priceCents?: number | undefined;
  readonly percentBps?: number | undefined;
  readonly minPriceCents?: number | undefined;
  readonly maxPriceCents?: number | undefined;
  readonly tiers?:
    readonly { readonly minSubtotalCents: number; readonly priceCents: number }[] | undefined;
}

function nonnegative(value: number, field: string) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError("Expected nonnegative integer " + field);
  return value;
}

export function resolveAddonPriceCents(
  config: AddonPricingConfig & { variantId: string },
  lines: readonly CartLine[],
): number {
  const { pricingMode = "fixed", variantId, priceCents = 0, tiers, percentBps } = config;
  if (!variantId.trim()) throw new RangeError("Expected a nonempty variantId");
  nonnegative(priceCents, "priceCents");
  if (pricingMode === "fixed") return priceCents;
  const subtotal = computeEligibleSubtotalCents(lines, {
    excludedVariantIds: [...(config.excludedVariantIds ?? []), variantId],
    excludedTags: config.excludedTags,
    giftMarkerAttributeKey: config.giftMarkerAttributeKey,
  });
  if (pricingMode === "subtotal_tiers") {
    if (!tiers?.length) throw new RangeError("Expected subtotal tiers");
    const seenThresholds = new Set<number>();
    let price = priceCents;
    let best = -1;
    for (const tier of tiers) {
      const minSubtotal = nonnegative(tier.minSubtotalCents, "minSubtotalCents");
      if (seenThresholds.has(minSubtotal))
        throw new RangeError("Duplicate subtotal tier threshold");
      seenThresholds.add(minSubtotal);
      nonnegative(tier.priceCents, "priceCents");
      if (minSubtotal <= subtotal && minSubtotal > best) {
        best = minSubtotal;
        price = tier.priceCents;
      }
    }
    return price;
  }
  if (percentBps === undefined || nonnegative(percentBps, "percentBps") > 10000)
    throw new RangeError("Expected percentBps from 0 to 10000");
  const min = nonnegative(config.minPriceCents ?? 0, "minPriceCents");
  const max = nonnegative(config.maxPriceCents ?? Number.MAX_SAFE_INTEGER, "maxPriceCents");
  if (min > max) throw new RangeError("Minimum price exceeds maximum");
  // Round once, half up, without overflowing the intermediate product.
  const cents = applyBasisPoints(subtotal, percentBps);
  return Math.max(min, Math.min(max, cents));
}
