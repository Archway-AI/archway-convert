// TypeScript port of convert-kernel `discounts.rs`. Inputs and outputs use the kernel JSON contract.
// Extensions the Rust kernel rejects: decimal `percentOff` (integers match exactly) and the
// distinct-variant percentage bundle (`variantIds`).

import type { QuantityBreakOffer } from "@archwayai/convert-rules-engine";

export interface KernelLineFilter {
  readonly requiredTag?: string | undefined;
  readonly requiredCollectionId?: string | undefined;
  readonly productIds?: readonly string[] | undefined;
}
export interface KernelLine {
  readonly lineId: string;
  readonly productId?: string | undefined;
  readonly variantId: string;
  readonly collectionIds?: readonly string[] | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly unitPriceCents: number;
  readonly quantity: number;
}
export interface Gift {
  variantId: string;
  quantity: number;
  customAttributes: { key: string; value: string }[];
}
export type KernelTier =
  | { readonly thresholdCents: number; readonly percentOff: number }
  | { readonly thresholdCents: number; readonly fixedCentsOff: number };
type Grouping = {
  readonly buyFilter?: KernelLineFilter | undefined;
  readonly getFilter?: KernelLineFilter | undefined;
  readonly maxUsesPerOrder?: number | undefined;
};
export type KernelOffer =
  | QuantityBreakOffer
  | {
      readonly type: "free_shipping";
      readonly thresholdCents: number;
      readonly message?: string | undefined;
    }
  | {
      readonly type: "free_gwp";
      readonly thresholdCents: number;
      readonly gift: {
        readonly variantId: string;
        readonly quantity: number;
        readonly customAttributes?: readonly { key: string; value: string }[] | undefined;
      };
    }
  | ({
      readonly type: "bxgy";
      readonly buyQuantity: number;
      readonly getQuantity: number;
      readonly percentOff: number;
    } & Grouping)
  | ({
      readonly type: "bundle";
      readonly quantity: number;
      readonly fixedPriceCents: number;
    } & Grouping)
  | {
      readonly type: "bundle";
      readonly variantIds: readonly string[];
      readonly percentOff: number;
      readonly maxUsesPerOrder?: number | undefined;
    }
  | { readonly type: "tiered_spend"; readonly tiers: readonly KernelTier[] };
export type KernelRule = KernelOffer & {
  readonly currencyCode: string;
  readonly requiredTag?: string | undefined;
  readonly excludedVariantIds?: readonly string[] | undefined;
  readonly excludedTags?: readonly string[] | undefined;
  readonly combinesWith?: import("./manifest.ts").CompiledDiscountRule["combinesWith"];
  readonly excludedTag?: string | undefined;
  readonly requiredCollectionId?: string | undefined;
};
export interface KernelDiscountInput {
  readonly cart: { readonly currencyCode: string; readonly lines: readonly KernelLine[] };
  readonly discount: KernelRule;
}
export interface KernelDiscountOutput {
  freeShippingUnlocked: boolean;
  totalDiscountCents: number;
  allocations: { lineId: string; discountCents: number }[];
  autoAddGifts: Gift[];
  reason?: string | undefined;
}

interface Line {
  lineId: string;
  productId?: string | undefined;
  variantId: string;
  collectionIds: readonly string[];
  tags: readonly string[];
  unit: bigint;
  quantity: bigint;
}
interface Outcome {
  freeShippingUnlocked?: boolean;
  total: bigint;
  allocations: { lineId: string; cents: bigint }[];
  gifts: Gift[];
  reason?: string | undefined;
}

const MAX = BigInt(Number.MAX_SAFE_INTEGER);
const declined = (reason: string): Outcome => ({ total: 0n, allocations: [], gifts: [], reason });
const byId = (a: { lineId: string }, b: { lineId: string }) =>
  a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0;
const cmp = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
const blank = (value: string) => value.trim() === "";
const int = (value: number) => {
  if (!Number.isSafeInteger(value)) throw new Error("invalid_integer");
  return BigInt(value);
};

function decimal(percent: number): [bigint, bigint] {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(percent));
  if (!match || percent > 100) throw new Error("invalid_percent");
  const fraction = match[2] ?? "";
  return [BigInt(match[1]! + fraction), 10n ** BigInt(fraction.length)];
}
function validPercent(percent: number) {
  try {
    decimal(percent);
    return true;
  } catch {
    return false;
  }
}
/** Round half up: `(amount * percent + 50) / 100`, exact for decimal percentages. */
export function percentage(amount: bigint, percent: number): bigint {
  const [numerator, scale] = decimal(percent);
  return (amount * numerator + 50n * scale) / (100n * scale);
}

function matches(filter: KernelLineFilter | undefined, line: Line) {
  return (
    (filter?.requiredTag === undefined || line.tags.includes(filter.requiredTag)) &&
    (filter?.requiredCollectionId === undefined ||
      line.collectionIds.includes(filter.requiredCollectionId)) &&
    (filter?.productIds === undefined ||
      (line.productId !== undefined && filter.productIds.includes(line.productId)))
  );
}
const subtotal = (lines: readonly Line[]) => lines.reduce((s, l) => s + l.quantity * l.unit, 0n);

// Largest remainders get the spare pennies. Line IDs break ties independently of cart order.
function allocateAmounts(amounts: [string, bigint][], total: bigint, discount: bigint): Outcome {
  if (discount === 0n) return declined("no_savings");
  let remaining = discount;
  const shares = amounts.map(([lineId, amount]) => {
    const numerator = amount * discount;
    const cents = numerator / total;
    remaining -= cents;
    return { lineId, cents, remainder: numerator % total };
  });
  shares.sort((a, b) => cmp(b.remainder, a.remainder) || byId(a, b) || cmp(a.cents, b.cents));
  for (const share of shares.slice(0, Number(remaining))) share.cents++;
  shares.sort(byId);
  return {
    total: discount,
    allocations: shares.filter((s) => s.cents > 0n).map(({ lineId, cents }) => ({ lineId, cents })),
    gifts: [],
  };
}
function allocate(lines: readonly Line[], total: bigint, discount: bigint) {
  return allocateAmounts(
    lines.map((l) => [l.lineId, l.quantity * l.unit]),
    total,
    discount,
  );
}

function selectCheapest(lines: Line[], quantity: bigint) {
  lines.sort((a, b) => cmp(a.unit, b.unit));
  for (const line of lines) {
    if (line.quantity > quantity) line.quantity = quantity;
    quantity -= line.quantity;
  }
}

function merge(outcome: Outcome) {
  outcome.allocations.sort(byId);
  outcome.allocations = outcome.allocations.reduce<Outcome["allocations"]>((merged, next) => {
    const last = merged.at(-1);
    if (last?.lineId === next.lineId) last.cents += next.cents;
    else merged.push({ ...next });
    return merged;
  }, []);
  return outcome;
}

function bundle(lines: Line[], quantity: bigint, price: bigint, uses: bigint): Outcome {
  lines.sort((a, b) => cmp(b.unit, a.unit));
  const outcome: Outcome = { total: 0n, allocations: [], gifts: [] };
  let group: [string, bigint][] = [];
  let needed = quantity;
  let amount = 0n;
  cart: for (const line of lines) {
    while (line.quantity > 0n && uses > 0n) {
      // Batch complete groups within a line, even for billion-unit quantities.
      let repeats = 1n;
      if (needed === quantity) {
        repeats = line.quantity / quantity;
        if (repeats > uses) repeats = uses;
        if (repeats < 1n) repeats = 1n;
      }
      const take = line.quantity < needed ? line.quantity : needed;
      const cents = line.unit * take;
      group.push([line.lineId, cents]);
      line.quantity -= take * repeats;
      amount += cents;
      needed -= take;
      if (needed > 0n) continue;
      if (amount <= price) {
        // Descending prices rule out savings in all remaining groups.
        if (outcome.total === 0n) return declined("no_savings");
        break cart;
      }
      const savings = allocateAmounts(group, amount, amount - price);
      group = [];
      outcome.total += savings.total * repeats;
      for (const a of savings.allocations)
        outcome.allocations.push({ ...a, cents: a.cents * repeats });
      uses -= repeats;
      needed = quantity;
      amount = 0n;
    }
  }
  if (outcome.total === 0n) return declined("threshold_not_met");
  return merge(outcome);
}

function percentBundle(
  lines: Line[],
  variantIds: readonly string[],
  percent: number,
  uses: bigint,
) {
  const groups = variantIds.map((id) => lines.filter((l) => l.variantId === id));
  let sets = uses;
  for (const group of groups) {
    const units = group.reduce((s, l) => s + l.quantity, 0n);
    if (units < sets) sets = units;
  }
  if (sets === 0n) return declined("threshold_not_met");
  for (const group of groups) selectCheapest(group, sets);
  const selected = groups.flat();
  const amount = subtotal(selected);
  return merge(allocate(selected, amount, percentage(amount, percent)));
}

const negative = (cap: number | undefined) => cap !== undefined && int(cap) < 0n;
const safe = (value: bigint) => {
  if (value > MAX) throw new Error("overflow");
  return Number(value);
};

function quantityBreak(lines: Line[], offer: QuantityBreakOffer): Outcome {
  // Lines arrive in ID order. Bucket order determines which rewards use the order cap first.
  const buckets = new Map<string, Line[]>();
  for (const line of lines) {
    if (!matches(offer, line)) continue;
    const key =
      offer.scope === "mix_and_match"
        ? ""
        : offer.scope === "per_product"
          ? line.productId
          : line.variantId;
    if (key === undefined || (offer.scope === "per_product" && blank(key))) continue;
    const group = buckets.get(key);
    if (group) group.push(line);
    else buckets.set(key, [line]);
  }
  let remaining = offer.maxUsesPerOrder === undefined ? undefined : int(offer.maxUsesPerOrder);
  let reason = "threshold_not_met";
  const outcome: Outcome = { total: 0n, allocations: [], gifts: [] };
  for (const key of [...buckets.keys()].toSorted()) {
    if (remaining === 0n) break;
    const bucket = buckets.get(key)!;
    const quantity = bucket.reduce((sum, line) => sum + line.quantity, 0n);
    const tier = offer.tiers.findLast((t) => int(t.minQuantity) <= quantity);
    if (!tier) continue;
    reason = "no_savings";
    const savedRemaining = remaining;
    if (tier.fixedCentsOff !== undefined) {
      if (subtotal(bucket) === 0n) continue;
      if (remaining !== undefined) remaining--;
    } else {
      for (const line of bucket) {
        // For a target price, allocate the exact savings of each unit.
        if (tier.fixedUnitPriceCents !== undefined) {
          const target = int(tier.fixedUnitPriceCents);
          line.unit = line.unit > target ? line.unit - target : 0n;
        }
        if (remaining !== undefined && line.unit > 0n) {
          if (line.quantity > remaining) line.quantity = remaining;
          remaining -= line.quantity;
        }
      }
    }
    const amount = subtotal(bucket);
    let discount = amount;
    if (tier.percentOff !== undefined) discount = percentage(amount, tier.percentOff);
    else if (tier.fixedCentsOff !== undefined && int(tier.fixedCentsOff) < amount)
      discount = int(tier.fixedCentsOff);
    const savings = allocate(bucket, amount, discount);
    if (savings.total === 0n) {
      remaining = savedRemaining;
      continue;
    }
    outcome.total += savings.total;
    outcome.allocations.push(...savings.allocations);
  }
  return outcome.total > 0n ? merge(outcome) : declined(reason);
}

function validateOffer(offer: KernelOffer) {
  switch (offer.type) {
    case "quantity_break": {
      if (
        offer.scope !== undefined &&
        !["per_variant", "per_product", "mix_and_match"].includes(offer.scope)
      )
        throw new Error("invalid_discount_input");
      if (negative(offer.maxUsesPerOrder) || !offer.tiers.length) throw new Error("invalid_tiers");
      let previous = 1;
      for (const tier of offer.tiers) {
        const rewardCount = [tier.percentOff, tier.fixedCentsOff, tier.fixedUnitPriceCents].filter(
          (v) => v !== undefined,
        ).length;
        const allowedKeys = new Set([
          "minQuantity",
          "percentOff",
          "fixedCentsOff",
          "fixedUnitPriceCents",
        ]);
        const hasUnknownKey = Object.entries(tier).some(
          ([k, v]) => v !== undefined && !allowedKeys.has(k),
        );
        if (
          int(tier.minQuantity) <= BigInt(previous) ||
          rewardCount !== 1 ||
          hasUnknownKey ||
          !(tier.percentOff !== undefined
            ? int(tier.percentOff) >= 1n && tier.percentOff <= 100
            : tier.fixedCentsOff !== undefined
              ? int(tier.fixedCentsOff) > 0n
              : tier.fixedUnitPriceCents !== undefined && int(tier.fixedUnitPriceCents) >= 0n)
        )
          throw new Error("invalid_tiers");
        previous = tier.minQuantity;
      }
      return;
    }
    case "free_shipping":
      if (int(offer.thresholdCents) < 0n) throw new Error("invalid_threshold");
      return;
    case "free_gwp":
      if (
        int(offer.gift.quantity) <= 0n ||
        blank(offer.gift.variantId) ||
        int(offer.thresholdCents) < 0n
      )
        throw new Error("invalid_gift");
      return;
    case "bxgy":
      if (
        negative(offer.maxUsesPerOrder) ||
        int(offer.buyQuantity) <= 0n ||
        int(offer.getQuantity) <= 0n ||
        !validPercent(offer.percentOff)
      )
        throw new Error("invalid_bxgy");
      return;
    case "bundle":
      if (
        negative(offer.maxUsesPerOrder) ||
        ("variantIds" in offer
          ? offer.variantIds.length < 2 ||
            new Set(offer.variantIds).size !== offer.variantIds.length ||
            !validPercent(offer.percentOff)
          : int(offer.quantity) <= 0n || int(offer.fixedPriceCents) < 0n)
      )
        throw new Error("invalid_bundle");
      return;
    case "tiered_spend": {
      const thresholds = offer.tiers.map((t) => t.thresholdCents);
      if (
        !offer.tiers.length ||
        new Set(thresholds).size !== thresholds.length ||
        offer.tiers.some(
          (tier) =>
            int(tier.thresholdCents) < 0n ||
            "percentOff" in tier === "fixedCentsOff" in tier ||
            ("percentOff" in tier ? !validPercent(tier.percentOff) : int(tier.fixedCentsOff) < 0n),
        )
      )
        throw new Error("invalid_tiers");
      return;
    }
    default:
      throw new Error("invalid_discount_input");
  }
}

function toLines(lines: readonly KernelLine[]): Line[] {
  let sum = 0n;
  const parsed = lines.map((line) => {
    const quantity = int(line.quantity);
    const unit = int(line.unitPriceCents);
    if (blank(line.lineId) || blank(line.variantId) || quantity < 0n || unit < 0n)
      throw new Error("invalid_line");
    sum += quantity * unit;
    if (sum > MAX) throw new Error("overflow");
    return {
      lineId: line.lineId,
      productId: line.productId,
      variantId: line.variantId,
      collectionIds: line.collectionIds ?? [],
      tags: line.tags ?? [],
      unit,
      quantity,
    };
  });
  return parsed.toSorted(byId);
}

export function isExcluded(
  line: Pick<KernelLine, "variantId" | "tags">,
  rule: Pick<KernelRule, "excludedVariantIds" | "excludedTag" | "excludedTags">,
) {
  return (
    rule.excludedVariantIds?.includes(line.variantId) ||
    line.tags?.some((tag) => tag === rule.excludedTag || rule.excludedTags?.includes(tag))
  );
}

function evaluate({ cart, discount }: KernelDiscountInput): Outcome {
  validateOffer(discount);
  let lines = toLines(cart.lines);
  if (blank(cart.currencyCode) || blank(discount.currencyCode)) throw new Error("invalid_currency");
  if (cart.currencyCode.toUpperCase() !== discount.currencyCode.toUpperCase())
    return declined("currency_mismatch");
  if (lines.some((line, i) => i > 0 && lines[i - 1]!.lineId === line.lineId))
    throw new Error("duplicate_line_id");
  lines = lines.filter((l) => l.quantity > 0n);
  const { requiredTag, requiredCollectionId } = discount;
  let giftExcludedByTag = false;
  if (lines.length) {
    if (discount.type === "free_gwp") {
      giftExcludedByTag = lines.some(
        (l) => l.variantId === discount.gift.variantId && isExcluded(l, discount),
      );
    }
    lines = lines.filter((l) => !isExcluded(l, discount));
    if (!lines.length)
      return declined(
        discount.type === "free_shipping" ||
          discount.excludedTags?.length ||
          discount.excludedVariantIds?.length
          ? "no_eligible_lines"
          : "excluded_by_tag",
      );
  }
  let gifts: Line[] = [];
  if (discount.type === "free_gwp") {
    if (discount.excludedVariantIds?.includes(discount.gift.variantId))
      return declined("no_eligible_lines");
    gifts = lines.filter((l) => l.variantId === discount.gift.variantId);
    lines = lines.filter((l) => l.variantId !== discount.gift.variantId);
    if (giftExcludedByTag && !gifts.length) return declined("no_eligible_lines");
  }
  if (requiredTag !== undefined) {
    lines = lines.filter((l) => l.tags.includes(requiredTag));
    if (!lines.length && discount.type !== "free_shipping") return declined("required_tag_missing");
  }
  if (requiredCollectionId !== undefined) {
    lines = lines.filter((l) => l.collectionIds.includes(requiredCollectionId));
    if (!lines.length && discount.type !== "free_shipping")
      return declined("required_collection_missing");
  }
  switch (discount.type) {
    case "quantity_break":
      return quantityBreak(lines, discount);
    case "free_shipping":
      if (!lines.length) return declined("no_eligible_lines");
      if (subtotal(lines) < BigInt(discount.thresholdCents)) return declined("below_threshold");
      return { total: 0n, allocations: [], gifts: [], freeShippingUnlocked: true };
    case "free_gwp": {
      if (!lines.length || subtotal(lines) < BigInt(discount.thresholdCents))
        return declined("threshold_not_met");
      let missing = BigInt(discount.gift.quantity);
      selectCheapest(gifts, missing);
      const outcome: Outcome = { total: 0n, allocations: [], gifts: [] };
      for (const line of gifts) {
        missing -= line.quantity;
        const cents = line.quantity * line.unit;
        if (cents > 0n) {
          outcome.total += cents;
          outcome.allocations.push({ lineId: line.lineId, cents });
        }
      }
      if (missing > 0n)
        outcome.gifts.push({
          variantId: discount.gift.variantId,
          quantity: Number(missing),
          customAttributes: (discount.gift.customAttributes ?? []).map(({ key, value }) => ({
            key,
            value,
          })),
        });
      else if (outcome.total === 0n) return declined("no_savings");
      outcome.allocations.sort(byId);
      return outcome;
    }
    case "bxgy": {
      const { buyFilter, getFilter } = discount;
      const buy = BigInt(discount.buyQuantity);
      const get = BigInt(discount.getQuantity);
      let buys = 0n;
      let gets = 0n;
      let shared = 0n;
      lines = lines.filter((line) => {
        const isBuy = matches(buyFilter, line);
        const isGet = matches(getFilter, line);
        if (isBuy) buys += line.quantity;
        if (isGet) gets += line.quantity;
        if (isBuy && isGet) shared += line.quantity;
        return isGet;
      });
      let groups = [(buys - shared + gets) / (buy + get), buys / buy, gets / get].reduce((a, b) =>
        a < b ? a : b,
      );
      if (discount.maxUsesPerOrder !== undefined && BigInt(discount.maxUsesPerOrder) < groups)
        groups = BigInt(discount.maxUsesPerOrder);
      if (groups === 0n) return declined("threshold_not_met");
      // Use buy-only units first, then reserve the most expensive shared units.
      let spareBuys = buys - groups * buy;
      let remaining = groups * get;
      lines.sort((a, b) => cmp(a.unit, b.unit));
      for (const line of lines) {
        if (line.quantity > remaining) line.quantity = remaining;
        if (matches(buyFilter, line)) {
          if (line.quantity > spareBuys) line.quantity = spareBuys;
          spareBuys -= line.quantity;
        }
        remaining -= line.quantity;
      }
      const amount = subtotal(lines);
      return allocate(lines, amount, percentage(amount, discount.percentOff));
    }
    case "bundle": {
      const uses = discount.maxUsesPerOrder === undefined ? MAX : BigInt(discount.maxUsesPerOrder);
      if ("variantIds" in discount)
        return percentBundle(lines, discount.variantIds, discount.percentOff, uses);
      const { buyFilter, getFilter } = discount;
      lines = lines.filter((l) => matches(buyFilter, l) && matches(getFilter, l));
      return bundle(lines, BigInt(discount.quantity), BigInt(discount.fixedPriceCents), uses);
    }
    case "tiered_spend": {
      const total = subtotal(lines);
      const tier = selectTier(discount.tiers, total);
      if (!tier) return declined("threshold_not_met");
      const fixed = "fixedCentsOff" in tier ? BigInt(tier.fixedCentsOff) : undefined;
      const amount =
        fixed === undefined
          ? percentage(total, (tier as { percentOff: number }).percentOff)
          : fixed < total
            ? fixed
            : total;
      return allocate(lines, total, amount);
    }
  }
}

/** Highest tier whose threshold the eligible subtotal meets. */
export function selectTier<T extends { readonly thresholdCents: number }>(
  tiers: readonly T[],
  subtotalCents: bigint,
): T | undefined {
  return tiers
    .toSorted((a, b) => a.thresholdCents - b.thresholdCents)
    .findLast((tier) => BigInt(tier.thresholdCents) <= subtotalCents);
}

/** Evaluate one discount exactly as `convert_kernel.wasm` does. Throws the kernel error code. */
export function evaluateKernelDiscount(input: KernelDiscountInput): KernelDiscountOutput {
  const { total, allocations, gifts, reason, freeShippingUnlocked = false } = evaluate(input);
  return {
    freeShippingUnlocked,
    totalDiscountCents: safe(total),
    allocations: allocations.map(({ lineId, cents }) => ({ lineId, discountCents: safe(cents) })),
    autoAddGifts: gifts,
    ...(reason === undefined ? {} : { reason }),
  };
}
