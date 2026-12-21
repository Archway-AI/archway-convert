import { evaluateRuleset } from "@archwayai/convert-rules-engine/evaluator";
import type { Ruleset } from "@archwayai/convert-rules-engine/types";
import { shortenIds } from "../../ids";

export const mugPriceCents = 2500;

export interface CatalogPreviewItem {
  readonly variantId: string;
  readonly productId: string;
  readonly label: string;
}

export const mugItem: CatalogPreviewItem = {
  variantId: "stoneware-mug",
  productId: "mug",
  label: "Stoneware mug",
};

const variantKeys = new Set([
  "variantId",
  "variantIds",
  "parentVariantId",
  "giftVariantId",
  "requiredVariantIds",
  "fromVariantId",
  "toVariantId",
  "merchandiseId",
  "excludedVariantIds",
]);
const productKeys = new Set(["productId", "productIds", "requiredProductIds"]);

/**
 * What the engine sees when nobody chose a currency. ISO 4217 reserves this code for "no currency",
 * so no rule that asks for a real one can match by accident.
 */
const NO_CURRENCY = "XXX";
export const cartCurrencyCode = (currency: string | null) => currency ?? NO_CURRENCY;

export function collectCatalogItems(sections: readonly unknown[]): CatalogPreviewItem[] {
  const variants = new Map<string, string>();
  const products = new Set<string>();
  const visit = (node: unknown, key?: string): void => {
    if (typeof node === "string") {
      if (key && variantKeys.has(key)) {
        if (!variants.has(node)) variants.set(node, node);
      } else if (key && productKeys.has(key)) {
        products.add(node);
      }
    } else if (Array.isArray(node)) {
      for (const child of node) visit(child, key);
    } else if (node && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if (typeof rec.variantId === "string" && typeof rec.productId === "string") {
        variants.set(rec.variantId, rec.productId);
      }
      for (const [childKey, child] of Object.entries(rec)) visit(child, childKey);
    }
  };
  visit(sections);
  variants.delete(mugItem.variantId);
  return [
    ...[...variants.entries()].map(([variantId, productId]) => ({
      variantId,
      productId,
      label: `Variant ${shortenIds(variantId)}`,
    })),
    ...[...products]
      .filter((id) => !variants.has(id))
      .map((id) => ({ variantId: id, productId: id, label: `Product ${shortenIds(id)}` })),
  ];
}

export function previewCart(
  ruleset: Ruleset,
  quantity: number,
  countryCode: string,
  item: CatalogPreviewItem = mugItem,
  unitPriceCents: number = mugPriceCents,
  currency: string | null = "USD",
) {
  return evaluateRuleset(ruleset, {
    countryCode,
    cart: {
      currencyCode: cartCurrencyCode(currency),
      subtotalCents: unitPriceCents * quantity,
      lines: [
        {
          lineId: "sandbox",
          productId: item.productId,
          variantId: item.variantId,
          quantity,
          unitPriceCents,
        },
      ],
    },
  });
}
