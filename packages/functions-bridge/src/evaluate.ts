import type { CartContext } from "@archwayai/convert-rules-engine";
import { z } from "zod";
import {
  evaluateKernelDiscount,
  selectTier,
  type Gift,
  type KernelDiscountInput,
  type KernelDiscountOutput,
  type KernelLine,
  type KernelRule,
} from "./kernel.ts";
import type { CompiledDiscountRule, FunctionManifest } from "./manifest.ts";

export interface Allocation {
  lineId: string;
  discountCents: number;
  messages: string[];
}
export interface CommerceFunctionOutput {
  totalDiscountCents: number;
  allocations: Allocation[];
  autoAddGifts: Gift[];
}
/** Shopify Discount Function `cart.lines.discounts.generate.run` result (API 2026-10). */
export interface ShopifyFunctionOutput {
  operations: Array<{
    productDiscountsAdd: {
      selectionStrategy: "FIRST" | "ALL";
      candidates: Array<{
        message: string;
        targets: Array<{ cartLine: { id: string; quantity?: number | undefined } }>;
        value: { fixedAmount: { amount: string; appliesToEachItem: false } };
      }>;
    };
  }>;
}
/** Evaluates one kernel request. Pass a `convert_kernel.wasm` binding to replace the TypeScript port. */
export type KernelEvaluator = (input: KernelDiscountInput) => KernelDiscountOutput;

const text = z.string().min(1);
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
      collectionIds: z.array(z.string()).optional(),
      tags: z.array(z.string()).optional(),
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
});
const currencies = new Set(Intl.supportedValuesOf("currency"));
const byLineId = (a: { lineId: string }, b: { lineId: string }) =>
  a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0;

/** ISO-4217 minor-unit digits. Throws for anything other than a known uppercase code. */
export function currencyDigits(currencyCode: string): number {
  if (!/^[A-Z]{3}$/.test(currencyCode) || !currencies.has(currencyCode))
    throw new Error("Invalid ISO-4217 currency code");
  const digits = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currencyCode,
  }).resolvedOptions().maximumFractionDigits;
  if (digits === undefined) throw new Error("Unknown currency minor units");
  return digits;
}
/** Exact decimal string for an amount in the currency's minor units. */
export function formatMinorUnits(amount: number, currencyCode: string): string {
  const digits = currencyDigits(currencyCode);
  const value = BigInt(money.parse(amount));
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
    discount: kernelRule(rule),
  };
}

/** Validate a kernel (or WASM) discount result and normalize it to the Commerce contract. */
export function fromKernelDiscountOutput(output: unknown): CommerceFunctionOutput {
  const { totalDiscountCents, allocations, autoAddGifts } = outputSchema.parse(output);
  const sum = allocations.reduce((s, a) => s + a.discountCents, 0);
  if (
    !Number.isSafeInteger(sum) ||
    sum !== totalDiscountCents ||
    new Set(allocations.map((a) => a.lineId)).size !== allocations.length
  )
    throw new Error("Inconsistent discount allocations");
  return {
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
export function evaluateDiscounts(
  { rules }: FunctionManifest,
  input: CartContext,
  kernel: KernelEvaluator = evaluateKernelDiscount,
): CommerceFunctionOutput {
  const cart = cartSchema.parse(input);
  currencyDigits(cart.currencyCode);
  const lines = new Map(cart.lines.map((line) => [line.lineId, line]));
  const total = cart.lines.reduce((s, l) => s + BigInt(l.quantity) * BigInt(l.unitPriceCents), 0n);
  if (lines.size !== cart.lines.length || total !== BigInt(cart.subtotalCents))
    throw new Error("Invalid cart lines or subtotal");

  const consumed = new Map<string, number>();
  const awarded = new Map<string, Allocation>();
  const autoAddGifts: Gift[] = [];
  const ordered = [
    ...rules.filter((r) => r.type === "free_gwp"),
    ...rules.filter((r) => r.type !== "free_gwp"),
  ];
  for (const rule of ordered) {
    const paid = cart.lines.map((l) => ({
      ...l,
      quantity: l.quantity - (consumed.get(l.lineId) ?? 0),
    }));
    const output = fromKernelDiscountOutput(
      kernel(toKernelDiscountInput(rule, { currencyCode: cart.currencyCode, lines: paid })),
    );
    const message =
      rule.type === "tiered_spend"
        ? (selectTier(
            rule.tiers,
            paid.reduce((s, l) => s + BigInt(l.quantity) * BigInt(l.unitPriceCents), 0n),
          )?.label ?? rule.key)
        : rule.message;
    for (const { lineId, discountCents } of output.allocations) {
      const line = lines.get(lineId);
      if (!line) throw new Error("Discount allocated to an unknown line");
      const prior = awarded.get(lineId);
      const cents = Math.min(
        discountCents,
        line.quantity * line.unitPriceCents - (prior?.discountCents ?? 0),
      );
      if (cents <= 0) continue;
      if (rule.type === "free_gwp")
        consumed.set(lineId, (consumed.get(lineId) ?? 0) + Math.floor(cents / line.unitPriceCents));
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
    totalDiscountCents: allocations.reduce((s, a) => s + a.discountCents, 0),
    allocations,
    autoAddGifts,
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
