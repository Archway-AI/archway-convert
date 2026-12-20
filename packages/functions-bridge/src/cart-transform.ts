import { currencyDigits } from "./evaluate.ts";
import { z } from "zod";
import { evaluateCartTransformWasm, type ConvertKernel } from "@archwayai/convert-rules-engine";
import { wasm } from "./wasm.ts";
import { createHash } from "node:crypto";
import { WELL_FORMED, wellFormed } from "./unicode.ts";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim() === s)
  .refine(wellFormed, WELL_FORMED);
const ids = z.array(id).readonly();
const cents = z.int().nonnegative();
const quantity = z.int().min(1).max(2000);
const part = z.strictObject({ variantId: id, quantity });
const mix = z
  .strictObject({ productIds: ids.optional(), tags: ids.optional(), quantity })
  .refine((m) => m.productIds?.length || m.tags?.length);
const merge = z
  .strictObject({
    type: z.literal("lines_merge"),
    parentVariantId: id,
    title: id,
    components: z.array(part).nonempty().readonly().optional(),
    mixAndMatch: mix.optional(),
    discountPercent: z.int().min(0).max(100).optional(),
    fixedBundlePriceCents: cents.optional(),
    maxBundlesPerOrder: z.int().min(1).max(2000).optional(),
  })
  .refine(
    (r) =>
      (r.components === undefined) !== (r.mixAndMatch === undefined) &&
      (r.discountPercent === undefined || r.fixedBundlePriceCents === undefined),
  );

const component = z.union([
  z.strictObject({ merchandiseId: id, quantity, weightBps: z.int().min(1).max(10000) }),
  z.strictObject({ merchandiseId: id, quantity, fixedUnitPriceCents: cents }),
]);
const expand = z.strictObject({
  type: z.literal("line_expand"),
  parentVariantId: id,
  components: z
    .array(component)
    .nonempty()
    .max(150)
    .refine((cs) => {
      const sum = cs.reduce((n, c) => n + ("weightBps" in c ? c.weightBps : 0), 0);
      return sum === 0 || sum === 10000;
    })
    .readonly(),
});
const tier = z.strictObject({ minSubtotalCents: cents, priceCents: cents });
const update = z.strictObject({
  type: z.literal("line_update"),
  variantId: id,
  excludedTags: ids.optional(),
  excludedVariantIds: ids.optional(),
  pricing: z.union([
    z
      .strictObject({
        percentOfEligibleSubtotalBps: z.int().min(0).max(10000),
        minCents: cents.optional(),
        maxCents: cents.optional(),
      })
      .refine((p) => (p.minCents ?? 0) <= (p.maxCents ?? Number.MAX_SAFE_INTEGER)),
    z.strictObject({
      tiers: z
        .array(tier)
        .nonempty()
        .refine((ts) =>
          ts.every((t, i) => i === 0 || t.minSubtotalCents > ts[i - 1]!.minSubtotalCents),
        )
        .readonly(),
    }),
  ]),
});
const rule = z.union([merge, expand, update]);
const currency = z.string().regex(/^[A-Z]{3}$/);
const config = z.strictObject({
  rules: z.array(rule).readonly(),
  currencyCode: currency.optional(),
  attributeKey: id.optional(),
});
const payload = config.extend({ schemaVersion: z.literal(1), tags: ids });
const signed = payload.extend({ digest: z.string().regex(/^[0-9a-f]{64}$/) });
function digest(value: z.output<typeof payload>) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export type CartTransformRule = z.input<typeof rule>;
export type CartTransformManifest = z.output<typeof signed>;

/** True when a rule prices in minor units, which only mean something in one currency. */
export function hasMonetaryAmountRules(rules: readonly CartTransformRule[]): boolean {
  return rules.some((r) =>
    r.type === "lines_merge"
      ? r.fixedBundlePriceCents !== undefined
      : r.type === "line_expand"
        ? r.components.some((c) => "fixedUnitPriceCents" in c)
        : "tiers" in r.pricing ||
          r.pricing.minCents !== undefined ||
          r.pricing.maxCents !== undefined,
  );
}

function requireCurrency(manifest: {
  readonly rules: readonly CartTransformRule[];
  readonly currencyCode?: string | undefined;
}) {
  if (manifest.currencyCode === undefined && hasMonetaryAmountRules(manifest.rules)) {
    throw new Error("currencyCode is required when cart transform rules carry minor-unit amounts");
  }
}

function collectTags(rules: readonly CartTransformRule[]) {
  return [
    ...new Set(
      rules.flatMap((r) =>
        r.type === "line_update"
          ? (r.excludedTags ?? [])
          : r.type === "lines_merge"
            ? (r.mixAndMatch?.tags ?? [])
            : [],
      ),
    ),
  ].toSorted();
}
export function compileCartTransformManifest(
  input: z.input<typeof config> | readonly CartTransformRule[],
): CartTransformManifest {
  const parsed = config.parse(Array.isArray(input) ? { rules: input } : input);
  requireCurrency(parsed);
  const body = { ...parsed, schemaVersion: 1 as const, tags: collectTags(parsed.rules) };
  return { ...body, digest: digest(body) };
}
function verifySignedManifest(input: unknown): CartTransformManifest {
  const { digest: expected, ...parsed } = signed.parse(
    typeof input === "string" ? JSON.parse(input) : input,
  );
  if (JSON.stringify(parsed.tags) !== JSON.stringify(collectTags(parsed.rules)))
    throw new Error("Invalid transform tag variables");
  if (digest(parsed) !== expected) throw new Error("Invalid cart transform manifest digest");
  return { ...parsed, digest: expected };
}
export function parseCartTransformManifest(input: unknown): CartTransformManifest {
  const manifest = verifySignedManifest(input);
  requireCurrency(manifest);
  return manifest;
}
/**
 * The digest of a manifest Convert signed, including one an earlier release wrote before monetary rules
 * had to name a currency. It only identifies Convert's node so the reconciler rewrites it in place;
 * such a manifest never evaluates (see `parseCartTransformManifest`).
 */
export function signedCartTransformDigest(input: unknown): string {
  return verifySignedManifest(input).digest;
}

const text = z.string().refine(wellFormed, WELL_FORMED);
const attribute = z.strictObject({ key: text, value: text });
const cartSchema = z.object({
  currencyCode: currency.optional(),
  lines: z
    .array(
      z.object({
        lineId: id,
        variantId: id,
        productId: id.optional(),
        quantity: z.int().positive().max(2147483647),
        unitPriceCents: cents,
        totalCents: cents.optional(),
        tags: ids.optional(),
        attributes: z.array(attribute).readonly().optional(),
        hasSellingPlan: z.boolean().optional(),
      }),
    )
    .readonly(),
});
export type CartTransformCart = z.input<typeof cartSchema>;
const price = z.strictObject({
  adjustment: z.strictObject({
    fixedPricePerUnit: z.strictObject({ amount: z.string().regex(/^\d+(\.\d{1,4})?$/) }),
  }),
});
const output = z.strictObject({
  operations: z.array(
    z.union([
      z.strictObject({ lineUpdate: z.strictObject({ cartLineId: id, price }) }),
      z.strictObject({
        lineExpand: z.strictObject({
          cartLineId: id,
          expandedCartItems: z
            .array(z.strictObject({ merchandiseId: id, quantity, price }))
            .nonempty()
            .max(150),
        }),
      }),
      z.strictObject({
        linesMerge: z.strictObject({
          cartLines: z.array(z.strictObject({ cartLineId: id, quantity })).nonempty(),
          parentVariantId: id,
          title: id,
          attributes: z.array(attribute),
          price: z
            .strictObject({
              percentageDecrease: z.strictObject({ value: z.string().regex(/^\d+(\.\d+)?$/) }),
            })
            .optional(),
        }),
      }),
    ]),
  ),
});
export type CartTransformResult = z.output<typeof output>;
export function evaluateCartTransform(
  manifest: unknown,
  cart: CartTransformCart,
  kernel?: ConvertKernel,
): CartTransformResult {
  const parsed = parseCartTransformManifest(manifest);
  const data = cartSchema.parse(cart);
  // Minor-unit amounts from another currency would misprice the cart (100 USD cents as 100 KRW), so fail closed.
  if (parsed.currencyCode !== undefined && parsed.currencyCode !== data.currencyCode) {
    return { operations: [] };
  }
  return output.parse(
    evaluateCartTransformWasm(kernel ?? wasm, {
      cart: {
        ...data,
        digits: data.currencyCode === undefined ? 2 : currencyDigits(data.currencyCode),
      },
      rules: parsed.rules,
    }),
  );
}
export function runShopifyCartTransformFunction(
  input: { readonly manifest: unknown; readonly cart: CartTransformCart },
  kernel?: ConvertKernel,
): CartTransformResult {
  return evaluateCartTransform(input.manifest, input.cart, kernel);
}
