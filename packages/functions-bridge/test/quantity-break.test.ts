import { describe, expect, it } from "vitest";
import {
  compileDiscountRulesToFunctionManifest as compile,
  effectiveShopifyDiscountClasses,
  evaluateKernelDiscount,
  parseFunctionManifest,
  runShopifyFunction,
  toKernelDiscountInput,
  wasmDiscount,
  type DiscountRule,
  type KernelLine,
} from "../src/index.ts";

const offer = {
  type: "quantity_break",
  key: "volume",
  currencyCode: "USD",
  message: "Volume savings",
  tiers: [
    { minQuantity: 2, percentOff: 50 },
    { minQuantity: 4, fixedCentsOff: 3 },
  ],
} as const;
const line = (lineId: string, variantId: string, quantity = 1, unitPriceCents = 101) => ({
  lineId,
  variantId,
  quantity,
  unitPriceCents,
  productId: "p",
  tags: ["eligible"],
  collectionIds: ["collection"],
});

function check(rule: DiscountRule, lines: KernelLine[]) {
  const manifest = parseFunctionManifest(compile([rule], "shopify_function"));
  const compiled = manifest.rules[0]!;
  expect(effectiveShopifyDiscountClasses(compiled)).toEqual(["PRODUCT"]);
  const input = toKernelDiscountInput(compiled, { currencyCode: "USD", lines });
  const result = wasmDiscount(input);
  expect(result).toEqual(evaluateKernelDiscount(input));
  expect(wasmDiscount({ ...input, cart: { ...input.cart, lines: lines.toReversed() } })).toEqual(
    result,
  );
  return result;
}

describe("quantity break product discounts", () => {
  it("qualifies split variants independently and rounds once per bucket", () => {
    const lines = [line("b", "v"), line("a", "v"), line("c", "other")];
    expect(check(offer, lines).allocations).toEqual([
      { lineId: "a", discountCents: 51 },
      { lineId: "b", discountCents: 50 },
    ]);
    const manifest = compile([offer], "shopify_function");
    expect(
      runShopifyFunction(manifest, { currencyCode: "USD", lines, subtotalCents: 303 }),
    ).toEqual({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "ALL",
            candidates: [
              {
                message: offer.message,
                targets: [{ cartLine: { id: "a" } }],
                value: { fixedAmount: { amount: "0.51", appliesToEachItem: false } },
              },
              {
                message: offer.message,
                targets: [{ cartLine: { id: "b" } }],
                value: { fixedAmount: { amount: "0.50", appliesToEachItem: false } },
              },
            ],
          },
        },
      ],
    });
  });

  it("breaks remainder ties in UTF-16 order and keeps zero-value groups out of the cap", () => {
    const rule = { ...offer, maxUsesPerOrder: 1, tiers: [{ minQuantity: 2, fixedCentsOff: 1 }] };
    expect(
      check(rule, [line("free", "a", 2, 0), line("\ue000", "b"), line("𐀀", "b")]).allocations,
    ).toEqual([{ lineId: "𐀀", discountCents: 1 }]);
  });

  it("groups variants by product and caps fixed rewards by bucket", () => {
    const lines = [
      line("a", "v", 2),
      line("b", "w", 2),
      { ...line("c", "z", 4, 1), productId: "q" },
    ];
    const rule = { ...offer, scope: "per_product" } as const;
    expect(check(rule, lines).totalDiscountCents).toBe(6);
    expect(check({ ...rule, maxUsesPerOrder: 1 }, lines).allocations).toEqual([
      { lineId: "a", discountCents: 2 },
      { lineId: "b", discountCents: 1 },
    ]);
    expect(
      check({ ...rule, tiers: [{ minQuantity: 2, fixedCentsOff: 999 }] }, lines).totalDiscountCents,
    ).toBe(408);
  });

  it("filters before qualification and discounts only selected units above the target price", () => {
    const lines = [
      line("a", "v", 1, 20),
      { ...line("b", "w", 3), productId: "q" },
      { ...line("c", "x", 5), tags: ["eligible", "old"] },
      { ...line("d", "x", 5), tags: ["eligible", "skip"] },
      line("e", "excluded", 5),
      { ...line("f", "x", 5), tags: [] },
      { ...line("g", "x", 5), collectionIds: [] },
      { ...line("h", "x", 5), productId: "other" },
    ];
    const rule = {
      ...offer,
      scope: "mix_and_match",
      requiredTag: "eligible",
      requiredCollectionId: "collection",
      productIds: ["p", "q"],
      excludedTag: "old",
      excludedTags: ["skip"],
      excludedVariantIds: ["excluded"],
      maxUsesPerOrder: 2,
      tiers: [
        { minQuantity: 4, fixedUnitPriceCents: 50 },
        { minQuantity: 5, percentOff: 100 },
      ],
    } as const;
    expect(check(rule, lines).allocations).toEqual([{ lineId: "b", discountCents: 102 }]);
    expect(check(rule, lines.slice(1)).reason).toBe("threshold_not_met");
    expect(
      check({ ...rule, tiers: [{ minQuantity: 4, percentOff: 50 }] }, lines).totalDiscountCents,
    ).toBe(61);
  });

  it("rejects malformed, unsorted, and ambiguous rewards before execution", () => {
    for (const tiers of [
      [],
      [{ minQuantity: 1, percentOff: 1 }],
      [{ minQuantity: 2, percentOff: 0 }],
      [{ minQuantity: 2, percentOff: 1.5 }],
      [{ minQuantity: 2, percentOff: 101 }],
      [{ minQuantity: 2, fixedCentsOff: 0 }],
      [{ minQuantity: 2, fixedUnitPriceCents: -1 }],
      [{ minQuantity: 2, percentOff: 1, fixedCentsOff: 2 }],
      offer.tiers.toReversed(),
      [offer.tiers[0], offer.tiers[0]],
    ]) {
      expect(() => compile([{ ...offer, tiers }], "shopify_function")).toThrow();
    }
  });
});
