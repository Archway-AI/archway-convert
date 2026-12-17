import { evaluateRuleset } from "@archwayai/convert-rules-engine/evaluator";
import type { Ruleset } from "@archwayai/convert-rules-engine/types";

export const mugPriceCents = 2500;

export function previewCart(ruleset: Ruleset, quantity: number, countryCode: string) {
  return evaluateRuleset(ruleset, {
    countryCode,
    cart: {
      currencyCode: "USD",
      subtotalCents: mugPriceCents * quantity,
      lines: [
        {
          lineId: "mug",
          productId: "mug",
          variantId: "stoneware-mug",
          quantity,
          unitPriceCents: mugPriceCents,
        },
      ],
    },
  });
}
