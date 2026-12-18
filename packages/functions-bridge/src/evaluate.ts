import { wasm } from "./wasm.ts";
import { WELL_FORMED, wellFormed } from "./unicode.ts";
import {
  evaluateDiscountsWasm,
  type DiscountInput,
  type CartContext,
} from "@archwayai/convert-rules-engine";
import { z } from "zod";
import {
  evaluateKernelDiscount,
  selectTier,
  isExcluded,
  type Gift,
  type KernelDiscountInput,
  type KernelDiscountOutput,
  type KernelLine,
  type KernelRule,
} from "./kernel.ts";
import {
  parseFunctionManifest,
  type CompiledDiscountRule,
  type FunctionManifest,
} from "./manifest.ts";

export interface Allocation {
  lineId: string;
  discountCents: number;
  messages: string[];
}
export interface CommerceFunctionOutput {
  freeShippingUnlocked?: boolean;
  totalDiscountCents: number;
  allocations: Allocation[];
  autoAddGifts: Gift[];
}
/** Shopify Discount Function `cart.lines.discounts.generate.run` result (API 2026-10). */
export interface ProductOperation {
  productDiscountsAdd: {
    selectionStrategy: "FIRST" | "ALL";
    candidates: Array<{
      message: string;
      targets: Array<{ cartLine: { id: string; quantity?: number | undefined } }>;
      value: { fixedAmount: { amount: string; appliesToEachItem: false } };
    }>;
  };
}
export interface OrderOperation {
  orderDiscountsAdd: {
    selectionStrategy: "FIRST";
    candidates: Array<{
      message: string;
      targets: Array<{ orderSubtotal: { excludedCartLineIds: string[] } }>;
      value: { fixedAmount: { amount: string } };
    }>;
  };
}
export interface ShopifyFunctionOutput {
  operations: Array<ProductOperation | OrderOperation>;
}
export interface ShopifyDeliveryFunctionOutput {
  operations: Array<{
    deliveryDiscountsAdd: {
      selectionStrategy: "ALL";
      candidates: Array<{
        message: string;
        targets: Array<{ deliveryGroup: { id: string } }>;
        value: { percentage: { value: "100.0" } };
      }>;
    };
  }>;
}

export type KernelEvaluator = (input: KernelDiscountInput) => KernelDiscountOutput;

const wellFormedText = z.string().refine(wellFormed, WELL_FORMED);
const text = z.string().min(1).refine(wellFormed, WELL_FORMED);
const money = z.int().nonnegative();
const cartSchema = z.object({
  currencyCode: z.string(),
  subtotalCents: money,
  lines: z.array(
    z.object({
      lineId: text,
      productId: text.optional(),
      variantId: text,
      quantity: z.int().positive(),
      unitPriceCents: money,
      collectionIds: z.array(wellFormedText).optional(),
      tags: z.array(wellFormedText).optional(),
    }),
  ),
});
const outputSchema = z.object({
  totalDiscountCents: money,
  allocations: z.array(
    z.object({
      lineId: text,
      discountCents: z.int().positive(),
      messages: z.array(z.string()).optional(),
    }),
  ),
  autoAddGifts: z.array(
    z.object({
      variantId: text,
      quantity: z.int().positive(),
      customAttributes: z.array(z.object({ key: z.string(), value: z.string() })).default([]),
    }),
  ),
  reason: z.string().optional(),
  freeShippingUnlocked: z.boolean().optional(),
});
// The rules-engine public types predate shipping. Validate the extended ABI here.
const wasmOutputSchema = outputSchema.extend({ freeShippingUnlocked: z.boolean() });
export const wasmDiscount: KernelEvaluator = (input) => {
  const output = evaluateDiscountsWasm(wasm, input as DiscountInput);
  return wasmOutputSchema.parse(output);
};

// Only the two pre-existing bridge-only offer shapes use the reference evaluator.
// Loading or evaluating a Rust offer never retries in JavaScript.
function defaultKernel(input: KernelDiscountInput) {
  const offer = input.discount;
  if (
    (offer.type === "bundle" && "variantIds" in offer) ||
    (offer.type === "bxgy" && !Number.isInteger(offer.percentOff)) ||
    (offer.type === "tiered_spend" &&
      offer.tiers.some((t) => "percentOff" in t && !Number.isInteger(t.percentOff)))
  )
    return evaluateKernelDiscount(input);
  return wasmDiscount(input);
}
const byLineId = (a: { lineId: string }, b: { lineId: string }) =>
  a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0;

/**
 * ISO-4217 Table A.1 minor-unit exponents, identical to `CURRENCIES`/`DIGITS` in
 * `crates/convert-kernel/src/shopify_abi.rs`. Never ask ICU: it reports display digits
 * (for example 0 for IDR, HUF, COP, AFN and ALL), which would diverge from the Rust kernel.
 * Codes are consecutive three-letter chunks; `DIGITS` holds one exponent per code.
 */
const CURRENCIES =
  "AEDAFNALLAMDANGAOAARSAUDAWGAZNBAMBBDBDTBGNBHDBIFBMDBNDBOBBRLBSDBTNBWPBYNBZDCADCDFCHFCLFCLPCNYCOPCRCCUCCUPCVECZKDJFDKKDOPDZDEGPERNETBEURFJDFKPGBPGELGHSGIPGMDGNFGTQGYDHKDHNLHRKHTGHUFIDRILSINRIQDIRRISKJMDJODJPYKESKGSKHRKMFKPWKRWKWDKYDKZTLAKLBPLKRLRDLSLLYDMADMDLMGAMKDMMKMNTMOPMRUMURMVRMWKMXNMYRMZNNADNGNNIONOKNPRNZDOMRPABPENPGKPHPPKRPLNPYGQARRONRSDRUBRWFSARSBDSCRSDGSEKSGDSHPSLESLLSOSSRDSSPSTNSVCSYPSZLTHBTJSTMTTNDTOPTRYTTDTWDTZSUAHUGXUSDUYIUYUUYWUZSVESVNDVUVWSTXAFXCDXCGXDRXOFXPFXSUYERZARZMWZWGZWL";
const DIGITS =
  "222222222222223022222222222240222222202222222222222202222222222320230222020322222223222222222222222222223222222022220222222222222222222232222220202422002022200222222";
const currencyTable: ReadonlyMap<string, number> = new Map(
  Array.from({ length: CURRENCIES.length / 3 }, (_, i) => [
    CURRENCIES.slice(i * 3, i * 3 + 3),
    Number(DIGITS[i]),
  ]),
);

/** ISO-4217 minor-unit digits. Throws for anything other than a known uppercase code. */
export function currencyDigits(currencyCode: string): number {
  const digits = currencyTable.get(currencyCode);
  if (digits === undefined) throw new Error("Invalid ISO-4217 currency code");
  return digits;
}
/** Exact decimal string for an amount in the currency's minor units. */
export function formatMinorUnits(amount: number, currencyCode: string): string {
  const digits = currencyDigits(currencyCode);
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError("Discount amount must be a non-negative safe integer");
  }
  const value = BigInt(amount);
  if (!digits) return String(value);
  const scale = 10n ** BigInt(digits);
  return `${value / scale}.${String(value % scale).padStart(digits, "0")}`;
}

function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
function kernelRule(rule: CompiledDiscountRule): KernelRule {
  const { currencyCode } = rule;
  switch (rule.type) {
    case "quantity_break":
      return defined({
        type: rule.type,
        currencyCode,
        scope: rule.scope,
        tiers: rule.tiers,
        productIds: rule.productIds,
        requiredTag: rule.requiredTag,
        requiredCollectionId: rule.requiredCollectionId,
        maxUsesPerOrder: rule.maxUsesPerOrder,
      });
    case "tiered_spend":
      return {
        type: rule.type,
        currencyCode,
        tiers: rule.tiers.map((tier) =>
          tier.rewardType === "fixed_discount"
            ? { thresholdCents: tier.thresholdCents, fixedCentsOff: tier.discountCents }
            : { thresholdCents: tier.thresholdCents, percentOff: tier.discountPercent },
        ),
      };
    case "free_shipping":
      return defined({
        type: rule.type,
        currencyCode,
        thresholdCents: rule.thresholdCents,
        message: rule.message,
      });
    case "free_gwp":
      return {
        type: rule.type,
        currencyCode,
        thresholdCents: rule.thresholdCents,
        gift: {
          variantId: rule.giftVariantId,
          quantity: rule.quantity,
          customAttributes: rule.customAttributes,
        },
      };
    case "bxgy":
      return defined({
        type: rule.type,
        currencyCode,
        buyQuantity: rule.buyQuantity,
        getQuantity: rule.getQuantity,
        percentOff: rule.discountPercent,
        buyFilter: rule.buyFilter,
        getFilter: rule.getFilter,
        maxUsesPerOrder: rule.maxUsesPerOrder,
      });
    case "bundle":
      return "variantIds" in rule
        ? defined({
            type: rule.type,
            currencyCode,
            variantIds: rule.variantIds,
            percentOff: rule.discountPercent,
            maxUsesPerOrder: rule.maxUsesPerOrder,
          })
        : defined({
            type: rule.type,
            currencyCode,
            quantity: rule.quantity,
            fixedPriceCents: rule.fixedPriceCents,
            buyFilter: rule.buyFilter,
            getFilter: rule.getFilter,
            maxUsesPerOrder: rule.maxUsesPerOrder,
          });
  }
}

/** Build the `convert_kernel.wasm` discount request for one compiled rule. */
export function toKernelDiscountInput(
  rule: CompiledDiscountRule,
  cart: { readonly currencyCode: string; readonly lines: readonly KernelLine[] },
): KernelDiscountInput {
  return {
    cart: {
      currencyCode: cart.currencyCode,
      lines: cart.lines.map((line) =>
        defined({
          lineId: line.lineId,
          productId: line.productId,
          variantId: line.variantId,
          collectionIds: line.collectionIds,
          tags: line.tags,
          unitPriceCents: line.unitPriceCents,
          quantity: line.quantity,
        }),
      ),
    },
    discount: defined({
      ...kernelRule(rule),
      excludedVariantIds: rule.excludedVariantIds,
      excludedTags: rule.excludedTags,
      excludedTag: rule.excludedTag,
      combinesWith: rule.combinesWith,
    }),
  };
}

/** Fast allocation consistency check when `defaultKernel` already validated the schema. */
function normalizeTrustedKernelOutput(result: KernelDiscountOutput): CommerceFunctionOutput {
  const { totalDiscountCents, allocations, autoAddGifts, freeShippingUnlocked } = result;
  let sum = 0;
  const seen = new Set<string>();
  for (const a of allocations) {
    if (!Number.isSafeInteger(a.discountCents) || a.discountCents <= 0) {
      throw new Error("Inconsistent discount allocations");
    }
    sum += a.discountCents;
    if (seen.has(a.lineId)) throw new Error("Inconsistent discount allocations");
    seen.add(a.lineId);
  }
  if (!Number.isSafeInteger(sum) || sum !== totalDiscountCents)
    throw new Error("Inconsistent discount allocations");
  return {
    ...(freeShippingUnlocked === undefined ? {} : { freeShippingUnlocked }),
    totalDiscountCents,
    allocations: allocations
      .map(({ lineId, discountCents }) => ({
        lineId,
        discountCents,
        messages: [] as string[],
      }))
      .toSorted(byLineId),
    autoAddGifts,
  };
}

/** Validate a kernel (or WASM) discount result and normalize it to the Commerce contract. */
export function fromKernelDiscountOutput(output: unknown): CommerceFunctionOutput {
  const { totalDiscountCents, allocations, autoAddGifts, freeShippingUnlocked } =
    outputSchema.parse(output);
  const sum = allocations.reduce((s, a) => s + a.discountCents, 0);
  if (
    !Number.isSafeInteger(sum) ||
    sum !== totalDiscountCents ||
    new Set(allocations.map((a) => a.lineId)).size !== allocations.length
  )
    throw new Error("Inconsistent discount allocations");
  return {
    ...(freeShippingUnlocked === undefined ? {} : { freeShippingUnlocked }),
    totalDiscountCents,
    allocations: allocations
      .map(({ lineId, discountCents, messages }) => ({
        lineId,
        discountCents,
        messages: messages ?? [],
      }))
      .toSorted(byLineId),
    autoAddGifts,
  };
}

/**
 * Apply every manifest rule to the cart. Gift rules run first, and the gift units they fully
 * discount are removed before later rules, so a gift never funds a threshold or absorbs a
 * discount. Awards stack in that order and each line is capped at its subtotal on both targets.
 */
function evaluateRules(
  { rules }: FunctionManifest,
  input: CartContext,
  target: "commerce" | "lines" | "delivery",
  kernel: KernelEvaluator = defaultKernel,
) {
  const cart = cartSchema.parse(input);
  currencyDigits(cart.currencyCode);
  const lines = new Map(cart.lines.map((line) => [line.lineId, line]));
  const total = cart.lines.reduce((s, l) => s + BigInt(l.quantity) * BigInt(l.unitPriceCents), 0n);
  if (lines.size !== cart.lines.length || total !== BigInt(cart.subtotalCents))
    throw new Error("Invalid cart lines or subtotal");

  const consumed = new Map<string, number>();
  const usedCents = new Map<string, number>();
  const awarded = new Map<string, Allocation>();
  const autoAddGifts: Gift[] = [];
  let shippingMessage: string | undefined;
  const orderMessages = new Set<string>();
  let orderCents = 0;
  const ordered = [
    ...rules.filter((r) => r.type === "free_gwp"),
    ...rules.filter((r) => r.type !== "free_gwp"),
  ];
  for (const rule of ordered) {
    if (rule.enabled === false) continue;
    if (target === "delivery" && rule.type !== "free_shipping" && rule.type !== "free_gwp")
      continue;
    if (target === "lines" && rule.type === "free_shipping") continue;
    const paid = cart.lines.map((l) => ({
      ...l,
      quantity: l.quantity - (consumed.get(l.lineId) ?? 0),
    }));
    const result = kernel(
      toKernelDiscountInput(rule, { currencyCode: cart.currencyCode, lines: paid }),
    );
    const output =
      kernel === defaultKernel
        ? normalizeTrustedKernelOutput(result)
        : fromKernelDiscountOutput(result);
    if (rule.type === "free_shipping") {
      if (
        result.freeShippingUnlocked === true &&
        !result.reason &&
        !output.totalDiscountCents &&
        !output.autoAddGifts.length
      )
        shippingMessage ??= rule.message ?? "Free shipping";
      continue;
    }
    const message =
      rule.type === "tiered_spend"
        ? (selectTier(
            rule.tiers,
            paid
              .filter((line) => !isExcluded(line, rule))
              .reduce((s, l) => s + BigInt(l.quantity) * BigInt(l.unitPriceCents), 0n),
          )?.label ?? rule.key)
        : rule.message;
    for (const { lineId, discountCents } of output.allocations) {
      const line = lines.get(lineId);
      if (!line || isExcluded(line, rule)) throw new Error("Discount allocated to an unknown line");
      const prior = awarded.get(lineId);
      const used = usedCents.get(lineId) ?? 0;
      const cents = Math.min(discountCents, line.quantity * line.unitPriceCents - used);
      if (cents <= 0) continue;
      if (rule.type === "free_gwp")
        consumed.set(lineId, (consumed.get(lineId) ?? 0) + Math.floor(cents / line.unitPriceCents));
      usedCents.set(lineId, used + cents);
      if (
        target === "lines" &&
        rule.type === "tiered_spend" &&
        rule.discountClass === "order" &&
        !rule.excludedTags?.length &&
        !rule.excludedVariantIds?.length &&
        !rule.excludedTag
      ) {
        orderCents += cents;
        orderMessages.add(message);
        continue;
      }
      if (!prior) awarded.set(lineId, { lineId, discountCents: cents, messages: [message] });
      else {
        prior.discountCents += cents;
        if (!prior.messages.includes(message)) prior.messages.push(message);
      }
    }
    autoAddGifts.push(...output.autoAddGifts);
  }
  const allocations = [...awarded.values()].toSorted(byLineId);
  return {
    shippingMessage,
    orderCents,
    orderMessages,
    totalDiscountCents: allocations.reduce((s, a) => s + a.discountCents, 0),
    allocations,
    autoAddGifts,
  };
}

export function evaluateDiscounts(
  manifest: FunctionManifest,
  cart: CartContext,
  kernel?: KernelEvaluator,
): CommerceFunctionOutput {
  const { totalDiscountCents, allocations, autoAddGifts, shippingMessage } = evaluateRules(
    manifest,
    cart,
    "commerce",
    kernel,
  );
  return {
    totalDiscountCents,
    allocations,
    autoAddGifts,
    ...(manifest.rules.some((rule) => rule.type === "free_shipping")
      ? { freeShippingUnlocked: shippingMessage !== undefined }
      : {}),
  };
}

export function formatCommerceFunctionOutput(output: unknown): CommerceFunctionOutput {
  return fromKernelDiscountOutput(output);
}

/** One `ALL` candidate per discounted line, so Shopify applies every allocated minor unit. */
export function formatShopifyFunctionOutput(
  output: unknown,
  currencyCode: string,
  fallbackMessage = "Discount",
): ShopifyFunctionOutput {
  currencyDigits(currencyCode);
  const { allocations } = fromKernelDiscountOutput(output);
  if (!allocations.length) return { operations: [] };
  return {
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: "ALL",
          candidates: allocations.map(({ lineId, discountCents, messages }) => ({
            message: messages.join(", ") || fallbackMessage,
            targets: [{ cartLine: { id: lineId } }],
            value: {
              fixedAmount: {
                amount: formatMinorUnits(discountCents, currencyCode),
                appliesToEachItem: false,
              },
            },
          })),
        },
      },
    ],
  };
}

function shopifyManifest(input: FunctionManifest) {
  const manifest = parseFunctionManifest(input);
  if (manifest.target !== "shopify_function") throw new Error("Invalid Shopify target");
  return manifest;
}

export function runShopifyFunction(
  input: FunctionManifest,
  cart: CartContext,
  kernel?: KernelEvaluator,
): ShopifyFunctionOutput {
  const result = evaluateRules(shopifyManifest(input), cart, "lines", kernel);
  const output = formatShopifyFunctionOutput(result, cart.currencyCode);
  if (result.orderCents > 0)
    output.operations.push({
      orderDiscountsAdd: {
        selectionStrategy: "FIRST",
        candidates: [
          {
            message: [...result.orderMessages].join(", "),
            targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
            value: {
              fixedAmount: { amount: formatMinorUnits(result.orderCents, cart.currencyCode) },
            },
          },
        ],
      },
    });
  return output;
}

export function runShopifyDeliveryFunction(
  input: FunctionManifest,
  cart: CartContext,
  deliveryGroupIds: readonly string[],
  kernel?: KernelEvaluator,
): ShopifyDeliveryFunctionOutput {
  const { shippingMessage } = evaluateRules(shopifyManifest(input), cart, "delivery", kernel);
  if (!shippingMessage || !deliveryGroupIds.length) return { operations: [] };
  // Throw so the extension fails closed, exactly like Rust, which rejects the whole input.
  if (deliveryGroupIds.some((id) => !wellFormed(id) || !id.trim()))
    throw new Error("Delivery group ids must be well-formed and non-blank");
  if (new Set(deliveryGroupIds).size !== deliveryGroupIds.length) return { operations: [] };
  return {
    operations: [
      {
        deliveryDiscountsAdd: {
          selectionStrategy: "ALL",
          candidates: [
            {
              message: shippingMessage,
              targets: deliveryGroupIds.map((id) => ({ deliveryGroup: { id } })),
              value: { percentage: { value: "100.0" } },
            },
          ],
        },
      },
    ],
  };
}
