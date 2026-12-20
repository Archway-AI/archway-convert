import { createHash } from "node:crypto";
import type { ProfileBlock } from "@archwayai/convert-config";
import { z } from "zod";
import { WELL_FORMED, wellFormed } from "./unicode.ts";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim() === value, "Identifiers must not have surrounding whitespace")
  .refine(wellFormed, WELL_FORMED);
const positive = z.int().positive();
const cents = z.int().nonnegative();
const percent = z
  .number()
  .positive()
  .max(100)
  .refine((value) => /^\d+(\.\d{1,6})?$/.test(String(value)), "At most six decimal places");
const currency = z.string().regex(/^[A-Z]{3}$/);
const settings = {
  enabled: z.boolean().optional(),
  excludedTag: id.optional(),
  excludedTags: z.array(id).readonly().optional(),
  excludedVariantIds: z.array(id).readonly().optional(),
  combinesWith: z
    .strictObject({
      orderDiscounts: z.boolean().optional(),
      productDiscounts: z.boolean().optional(),
      shippingDiscounts: z.boolean().optional(),
    })
    .optional(),
};
const base = { key: id, message: id, currencyCode: currency, ...settings };
const filter = z.strictObject({
  requiredTag: id.optional(),
  requiredCollectionId: id.optional(),
  productIds: z.array(id).min(1).readonly().optional(),
});
const grouping = {
  buyFilter: filter.optional(),
  getFilter: filter.optional(),
  maxUsesPerOrder: positive.optional(),
};
const tier = z.discriminatedUnion("rewardType", [
  z.strictObject({
    thresholdCents: cents,
    rewardType: z.literal("fixed_discount"),
    discountCents: positive,
    label: id,
  }),
  z.strictObject({
    thresholdCents: cents,
    rewardType: z.literal("percent_discount"),
    discountPercent: percent,
    label: id,
  }),
]);
const minQuantity = z.int().min(2);
const quantityTier = z.union([
  z.strictObject({ minQuantity, percentOff: z.int().min(1).max(100) }),
  z.strictObject({ minQuantity, fixedCentsOff: positive }),
  z.strictObject({ minQuantity, fixedUnitPriceCents: cents }),
]);
const rule = z.union([
  z.strictObject({
    type: z.literal("quantity_break"),
    ...base,
    ...filter.shape,
    scope: z.enum(["per_variant", "per_product", "mix_and_match"]).default("per_variant"),
    tiers: z
      .array(quantityTier)
      .min(1)
      .refine(
        (ts) => ts.every((t, i) => i === 0 || ts[i - 1]!.minQuantity < t.minQuantity),
        "Quantity thresholds must be strictly increasing",
      )
      .readonly(),
    maxUsesPerOrder: positive.optional(),
  }),
  z.strictObject({
    type: z.literal("tiered_spend"),
    key: id,
    currencyCode: currency,
    ...settings,
    discountClass: z.enum(["product", "order"]).optional(),
    tiers: z
      .array(tier)
      .min(1)
      .refine((ts) => new Set(ts.map((t) => t.thresholdCents)).size === ts.length)
      .transform((ts) => ts.toSorted((a, b) => a.thresholdCents - b.thresholdCents))
      .readonly(),
  }),
  z.strictObject({
    type: z.literal("free_shipping"),
    ...base,
    message: id.optional(),
    thresholdCents: cents,
  }),
  z.strictObject({
    type: z.literal("free_gwp"),
    ...base,
    thresholdCents: cents,
    giftVariantId: id,
    quantity: positive.default(1),
    customAttributes: z
      .array(
        z.strictObject({
          key: id,
          value: z.string().max(256).refine(wellFormed, WELL_FORMED),
        }),
      )
      .max(10)
      .readonly()
      .default([]),
  }),
  z.strictObject({
    type: z.literal("bundle"),
    ...base,
    variantIds: z
      .array(id)
      .min(2)
      .readonly()
      .refine((ids) => new Set(ids).size === ids.length),
    discountPercent: percent,
    maxUsesPerOrder: positive.optional(),
  }),
  z.strictObject({
    type: z.literal("bundle"),
    ...base,
    quantity: positive,
    fixedPriceCents: cents,
    ...grouping,
  }),
  z.strictObject({
    type: z.literal("bxgy"),
    ...base,
    buyQuantity: positive,
    getQuantity: positive,
    discountPercent: percent,
    ...grouping,
  }),
]);
const manifest = z.strictObject({
  version: z.literal(1),
  target: z.enum(["commerce_wasm", "shopify_function"]),
  rules: z
    .array(rule)
    .readonly()
    .refine((rs) => new Set(rs.map((r) => r.key)).size === rs.length),
});
const signed = manifest.extend({ digest: z.string().regex(/^[0-9a-f]{64}$/) });
/** Compiler input. Defaults (gift quantity 1, no attributes) apply during compilation. */
export type DiscountRule = z.input<typeof rule>;
/** Validated rule with canonical tier order and defaults applied. */
export type CompiledDiscountRule = z.output<typeof rule>;
export type FunctionManifest = z.output<typeof signed>;
export type FunctionTarget = FunctionManifest["target"];

export function compileDiscountRulesToFunctionManifest(
  rules: readonly DiscountRule[],
  target: FunctionTarget,
): FunctionManifest {
  const payload = manifest.parse({ version: 1, target, rules });
  return { ...payload, digest: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}
export function parseFunctionManifest(input: unknown): FunctionManifest {
  // Single Zod pass (signed already validates every rule, target, and canonical tier ordering).
  const { digest, version, target, rules } = signed.parse(input);
  const payload = { version, target, rules };
  const expected = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  if (digest !== expected) throw new Error("Invalid function manifest digest");
  return { ...payload, digest };
}

export function profileDiscountRules(blocks: readonly ProfileBlock[]): DiscountRule[] {
  const rules: DiscountRule[] = [];
  for (const block of blocks) {
    if (!block.enabled || block.blockType !== "smart_cart_progress_bar") continue;
    const { key } = block;
    // Exclusions bound every reward: excluded lines never count toward a threshold or receive a discount.
    const scope = {
      currencyCode: block.currencyCode,
      ...(block.excludedVariantIds?.length ? { excludedVariantIds: block.excludedVariantIds } : {}),
      ...(block.excludedTags?.length ? { excludedTags: block.excludedTags } : {}),
    };
    const tiers: z.input<typeof tier>[] = [];
    for (const t of block.tiers) {
      const { thresholdCents, label } = t;
      switch (t.rewardType) {
        case "free_shipping":
          rules.push({
            type: "free_shipping",
            key: key + ".shipping." + thresholdCents,
            ...scope,
            thresholdCents,
            message: label,
          });
          break;
        case "free_gift":
          rules.push({
            type: "free_gwp",
            key: key + ".gift." + thresholdCents,
            ...scope,
            thresholdCents,
            message: label,
            giftVariantId: t.giftVariantId!,
          });
          break;
        case "fixed_discount":
          tiers.push({
            thresholdCents,
            label,
            rewardType: t.rewardType,
            discountCents: t.discountCents!,
          });
          break;
        case "percent_discount":
          tiers.push({
            thresholdCents,
            label,
            rewardType: t.rewardType,
            discountPercent: t.discountPercent!,
          });
          break;
      }
    }
    if (tiers.length) rules.push({ type: "tiered_spend", key, ...scope, tiers });
  }
  return rules;
}
