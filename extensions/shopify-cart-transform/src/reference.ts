import {
  parseCartTransformManifest,
  parseExactDecimalMoneyResult,
  runShopifyCartTransformFunction,
  type CartTransformResult,
} from "@archwayai/convert-functions-bridge";

interface Money {
  amount: string;
  currencyCode: string;
}
interface Attribute {
  key: string;
  value: string | null;
}
interface InputLine {
  id: string;
  quantity: number;
  sellingPlanAllocation?: { sellingPlan?: { id: string } | null } | null;
  cost: { amountPerQuantity: Money; totalAmount: Money };
  attributes?: Attribute | Attribute[] | null;
  merchandise: {
    __typename: string;
    id?: string;
    product?: { id: string; hasTags?: { tag: string; hasTag: boolean }[] };
  };
}
interface Input {
  cart: { lines: InputLine[] };
  cartTransform: { metafield: { jsonValue: unknown } };
}
function minorUnits(money: Money, code: string) {
  if (money.currencyCode !== code || typeof money.amount !== "string")
    throw new Error("Invalid money");
  const parsed = parseExactDecimalMoneyResult(money.amount, code);
  if (parsed.ok) return parsed.minorUnits;
  if (parsed.reason === "invalid_currency") throw new Error("Invalid ISO-4217 currency code");
  if (parsed.reason === "invalid_format") throw new Error("Invalid money");
  if (parsed.reason === "fractional_minor_unit") throw new Error("Fractional minor unit");
  throw new Error("Amount overflow");
}

function decode({ cart, cartTransform }: Input) {
  const manifest = parseCartTransformManifest(cartTransform.metafield.jsonValue);
  const currencyCode = cart.lines[0]?.cost.amountPerQuantity.currencyCode;
  if (!currencyCode) throw new Error("No cart currency");
  const lines = cart.lines.flatMap(
    ({ id, quantity, sellingPlanAllocation, cost, merchandise, attributes }) => {
      // oxlint-disable-next-line no-underscore-dangle -- GraphQL discriminator
      const kind = merchandise.__typename;
      if (kind === "CustomProduct") return [];
      if (kind !== "ProductVariant" || !merchandise.id || !merchandise.product?.id)
        throw new Error("Invalid merchandise");
      const matches = new Map((merchandise.product.hasTags ?? []).map((t) => [t.tag, t.hasTag]));
      if (manifest.tags.some((tag) => typeof matches.get(tag) !== "boolean"))
        throw new Error("Missing tag data");
      const attrs = Array.isArray(attributes) ? attributes : attributes ? [attributes] : [];
      return [
        {
          lineId: id,
          quantity,
          variantId: merchandise.id,
          productId: merchandise.product.id,
          tags: manifest.tags.filter((t) => matches.get(t)),
          attributes: attrs.flatMap(({ key, value }) => (value === null ? [] : [{ key, value }])),
          unitPriceCents: minorUnits(cost.amountPerQuantity, currencyCode),
          totalCents: minorUnits(cost.totalAmount, currencyCode),
          hasSellingPlan: Boolean(sellingPlanAllocation),
        },
      ];
    },
  );
  return { manifest, cart: { currencyCode, lines } };
}

/** Invalid input must leave the shopper's cart unchanged. */
export function runCartTransform(rawInput: unknown): CartTransformResult {
  try {
    return runShopifyCartTransformFunction(decode(rawInput as Input));
  } catch {
    return { operations: [] };
  }
}
