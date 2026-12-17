import { evaluateRuleset } from "@archwayai/convert-rules-engine/evaluator";
import type { Ruleset } from "@archwayai/convert-rules-engine/types";

export const mugPriceCents = 2500;

/** A cart line the sandbox can simulate. */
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
 * Collects the variant and product IDs a workspace profile references, so the sandbox
 * can simulate carts holding real workspace items. Variants come first, then products.
 */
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
      label: `Variant ${variantId}`,
    })),
    ...[...products]
      .filter((id) => !variants.has(id))
      .map((id) => ({ variantId: id, productId: id, label: `Product ${id}` })),
  ];
}

export function previewCart(
  ruleset: Ruleset,
  quantity: number,
  countryCode: string,
  item: CatalogPreviewItem = mugItem,
  unitPriceCents: number = mugPriceCents,
) {
  return evaluateRuleset(ruleset, {
    countryCode,
    cart: {
      currencyCode: "USD",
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
