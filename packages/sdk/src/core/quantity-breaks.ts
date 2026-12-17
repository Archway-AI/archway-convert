import { applyBasisPoints, percentSaved } from "./money.js";
import type { Cart, CartLineInput, LineAttribute } from "./cart.js";
import {
  resolveOfferAction,
  type AttributeBinding,
  type OfferActionOptions,
} from "./context-binding.js";

/** Rewards apply per unit. Percentages are whole numbers, rounded half up on the final unit price. */
export type QuantityReward =
  | { type: "percent_off"; percent: number }
  | { type: "fixed_cents_off"; cents: number }
  | { type: "fixed_unit_price_cents"; cents: number };

export interface QuantityBreakTier {
  minQuantity: number;
  reward: QuantityReward;
  badge?: string;
  defaultSelected?: boolean;
}

export interface QuantityAddon {
  variantId: string;
  label: string;
  unitPriceCents: number;
  quantity?: number;
  attributes?: readonly LineAttribute[];
}

export interface QuantityBreakConfig {
  tiers: readonly QuantityBreakTier[];
  bundleKey?: string;
  attributeBinding?: AttributeBinding;
  /** Available plan for the optional subscription checkbox. */
  sellingPlanId?: string;
  addons?: readonly QuantityAddon[];
}

export interface QuantityBreakInput extends OfferActionOptions {
  variantId: string;
  productId?: string;
  unitPriceCents: number;
  cart?: Pick<Cart, "lines">;
  sellingPlanId?: string;
  checkedAddonVariantIds?: readonly string[];
}

function integer(value: number, min = 0) {
  if (!Number.isSafeInteger(value) || value < min)
    throw new RangeError(`Expected a safe integer of at least ${min}`);
  return value;
}

function identifier(value: string) {
  if (!value.trim()) throw new RangeError("Expected a nonempty identifier");
  return value;
}

function discountedPrice(base: number, reward?: QuantityReward) {
  integer(base);
  if (!reward) return base;
  switch (reward.type) {
    case "percent_off":
      if (integer(reward.percent) > 100) throw new RangeError("Percent must be at most 100");
      return applyBasisPoints(base, (100 - reward.percent) * 100);
    case "fixed_cents_off":
      return Math.max(0, base - integer(reward.cents));
    case "fixed_unit_price_cents":
      return Math.min(base, integer(reward.cents));
  }
}

function prices(compareAtTotalCents: number, totalCents: number) {
  const savingsCents = integer(compareAtTotalCents) - integer(totalCents);
  const savingsPercent = percentSaved(savingsCents, compareAtTotalCents);
  return { compareAtTotalCents, totalCents, savingsCents, savingsPercent };
}

function orderedTiers<T extends { minQuantity: number; reward?: QuantityReward }>(
  tiers: readonly T[],
) {
  const sorted = tiers.toSorted((a, b) => a.minQuantity - b.minQuantity);
  for (const [index, tier] of sorted.entries()) {
    if (integer(tier.minQuantity, 1) === sorted[index - 1]?.minQuantity)
      throw new RangeError("Duplicate tier quantity");
    discountedPrice(0, tier.reward);
  }
  return sorted;
}

/** Checked extras count towards both totals, never the volume threshold. */
export function evaluateQuantityBreaks(config: QuantityBreakConfig, input: QuantityBreakInput) {
  const tiers = orderedTiers(config.tiers).map((tier) => ({
    ...tier,
    unitPriceCents: discountedPrice(input.unitPriceCents, tier.reward),
  }));
  const quantity = integer(
    input.quantity ??
      tiers.find((t) => t.defaultSelected)?.minQuantity ??
      tiers[0]?.minQuantity ??
      1,
    1,
  );
  const selectedTier = tiers.findLast((t) => t.minQuantity <= quantity);
  const unitPriceCents = selectedTier?.unitPriceCents ?? integer(input.unitPriceCents);
  const bundleKey = input.bundleKey ?? config.bundleKey;
  const action = resolveOfferAction(
    {
      variantId: identifier(input.variantId),
      ...(input.productId !== undefined && { productId: input.productId }),
      ...(config.attributeBinding && { attributeBinding: config.attributeBinding }),
    },
    input.cart ?? { lines: [] },
    {
      ...input,
      returnContext: input.returnContext ?? "pdp",
      quantity,
      excludeInCart: input.excludeInCart ?? false,
      ...(bundleKey !== undefined && { bundleKey: identifier(bundleKey) }),
    },
  );
  const cartLinesToAdd: CartLineInput[] = [];
  if (action.kind === "direct_add") {
    cartLinesToAdd.push({
      merchandiseId: action.variantId,
      quantity,
      attributes: action.attributes,
      ...(input.sellingPlanId !== undefined && { sellingPlanId: identifier(input.sellingPlanId) }),
    });
  }
  if (config.sellingPlanId !== undefined) identifier(config.sellingPlanId);
  const checked = new Set(action.kind === "direct_add" ? input.checkedAddonVariantIds : []);
  let addonTotalCents = 0;
  for (const addon of config.addons ?? []) {
    const addonVariantId = identifier(addon.variantId);
    const count = integer(addon.quantity ?? 1, 1);
    const price = integer(addon.unitPriceCents);
    if (!checked.delete(addonVariantId)) continue;
    addonTotalCents += price * count;
    cartLinesToAdd.push({
      merchandiseId: addonVariantId,
      quantity: count,
      attributes: addon.attributes ?? [],
    });
  }
  return {
    tiers,
    selectedTier,
    quantity,
    unitPriceCents,
    action,
    cartLinesToAdd,
    addonTotalCents,
    ...prices(
      input.unitPriceCents * quantity + addonTotalCents,
      unitPriceCents * quantity + addonTotalCents,
    ),
  };
}

export interface BundleSlot {
  key: string;
  min?: number;
  max?: number;
}

export type BundleBuilderConfig = {
  bundleKey: string;
  slots?: readonly BundleSlot[];
} & (
  | { requiredCount: number; reward?: QuantityReward; tiers?: never }
  | { tiers: readonly { minQuantity: number; reward: QuantityReward }[]; requiredCount?: never }
);

export interface BundleItem {
  variantId: string;
  unitPriceCents: number;
  quantity: number;
  slotKey?: string;
  attributes?: readonly LineAttribute[];
}

/** Boxes can be checked out at each configured size. Earlier rewards remain unlocked between sizes. */
export function evaluateBundleBuilder(
  config: BundleBuilderConfig,
  selectedItems: readonly BundleItem[],
) {
  const bundleKey = identifier(config.bundleKey);
  const tiers = config.tiers
    ? orderedTiers(config.tiers)
    : (() => {
        if (config.reward) discountedPrice(0, config.reward);
        return [{ minQuantity: integer(config.requiredCount, 1), reward: config.reward }];
      })();
  const largest = tiers.at(-1);
  if (!largest) throw new RangeError("Expected at least one bundle size");
  let count = 0;
  const counts = new Map<string, number>();
  for (const item of selectedItems) {
    identifier(item.variantId);
    count = integer(count + integer(item.quantity, 1));
    if (item.slotKey !== undefined)
      counts.set(identifier(item.slotKey), (counts.get(item.slotKey) ?? 0) + item.quantity);
  }
  const slots = (config.slots ?? []).map((slot) => {
    const min = integer(slot.min ?? 0);
    const max = integer(slot.max ?? largest.minQuantity, min);
    const selected = counts.get(identifier(slot.key)) ?? 0;
    return {
      ...slot,
      min,
      max,
      selected,
      remaining: Math.max(0, min - selected),
      exceeded: selected > max,
    };
  });
  const slotKeys = new Set(slots.map((slot) => slot.key));
  if (slotKeys.size !== slots.length) throw new RangeError("Duplicate bundle slot");
  const validSlots =
    slots.every((slot) => !slot.remaining && !slot.exceeded) &&
    (!slots.length ||
      selectedItems.every((item) => item.slotKey !== undefined && slotKeys.has(item.slotKey)));
  const unlockedTier = tiers.findLast((t) => t.minQuantity <= count);
  const target = tiers.find((t) => t.minQuantity >= count) ?? largest;
  const readyToAdd = validSlots && count === target.minQuantity;
  let compareAt = 0;
  let total = 0;
  const cartLinesToAdd: CartLineInput[] = [];
  for (const item of selectedItems) {
    compareAt += item.quantity * item.unitPriceCents;
    total += item.quantity * discountedPrice(item.unitPriceCents, unlockedTier?.reward);
    if (readyToAdd)
      cartLinesToAdd.push({
        merchandiseId: item.variantId,
        quantity: item.quantity,
        attributes: [
          ...(item.attributes ?? []).filter(
            (a) => a.key !== "_bundle_key" && a.key !== "_bundle_slot",
          ),
          { key: "_bundle_key", value: bundleKey },
          ...(item.slotKey ? [{ key: "_bundle_slot", value: item.slotKey }] : []),
        ],
      });
  }
  return {
    count,
    slots,
    requiredCount: target.minQuantity,
    remainingSlots: Math.max(0, target.minQuantity - count),
    unlockedTier,
    readyToAdd,
    cartLinesToAdd,
    ...prices(compareAt, total),
  };
}
