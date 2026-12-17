import { expect, it } from "vitest";
import { compileCartTransformManifest as compile } from "@archwayai/convert-functions-bridge";
import { runCartTransform } from "../src/index.ts";

function line(id: string, amount: string, skip = false) {
  const money = { amount, currencyCode: "USD" };
  return {
    id,
    quantity: 1,
    cost: { amountPerQuantity: money, totalAmount: money },
    merchandise: {
      __typename: "ProductVariant",
      id,
      product: { id: "p", hasTags: [{ tag: "skip", hasTag: skip }] },
    },
  };
}
const input = (jsonValue: unknown, lines: ReturnType<typeof line>[]) => ({
  cart: { lines },
  cartTransform: { metafield: { jsonValue } },
});
const price = (amount: string) => ({ adjustment: { fixedPricePerUnit: { amount } } });
const protection = compile([
  {
    type: "line_update",
    variantId: "protection",
    excludedTags: ["skip"],
    excludedVariantIds: ["gift"],
    pricing: { percentOfEligibleSubtotalBps: 250 },
  },
]);

it("merges only a complete set and forwards keyed attributes", () => {
  const manifest = compile([
    {
      type: "lines_merge",
      parentVariantId: "parent",
      title: "Pair",
      discountPercent: 10,
      components: [
        { variantId: "a", quantity: 1 },
        { variantId: "b", quantity: 1 },
      ],
    },
  ]);
  const a = { ...line("a", "10.00"), attributes: { key: "bundle", value: "one" } };
  expect(runCartTransform(input(manifest, [a]))).toEqual({ operations: [] });
  expect(runCartTransform(input(manifest, [line("b", "5.00"), a]))).toEqual({
    operations: [
      {
        linesMerge: {
          parentVariantId: "parent",
          title: "Pair",
          price: { percentageDecrease: { value: "10" } },
          cartLines: [
            { cartLineId: "a", quantity: 1 },
            { cartLineId: "b", quantity: 1 },
          ],
          attributes: [a.attributes],
        },
      },
    ],
  });
});
it("expands a parent without losing the last cent", () => {
  const manifest = compile([
    {
      type: "line_expand",
      parentVariantId: "parent",
      components: [
        { merchandiseId: "a", quantity: 1, weightBps: 5000 },
        { merchandiseId: "b", quantity: 1, weightBps: 5000 },
      ],
    },
  ]);
  expect(runCartTransform(input(manifest, [line("parent", "15.010")]))).toEqual({
    operations: [
      {
        lineExpand: {
          cartLineId: "parent",
          expandedCartItems: [
            { merchandiseId: "a", quantity: 1, price: price("7.51") },
            { merchandiseId: "b", quantity: 1, price: price("7.50") },
          ],
        },
      },
    ],
  });
});
it("excludes the target, excluded variants and tagged lines from protection pricing", () => {
  const lines = [
    line("protection", "8.00"),
    line("gift", "5.99"),
    line("other", "50", true),
    line("item", "100.20"),
  ];
  expect(runCartTransform(input(protection, lines))).toEqual({
    operations: [{ lineUpdate: { cartLineId: "protection", price: price("2.51") } }],
  });
});
it("fails closed on invalid manifests, missing tags or invalid money", () => {
  const target = line("protection", "1");
  const incomplete = line("item", "5");
  incomplete.merchandise.product.hasTags = [];
  for (const raw of [
    null,
    {},
    input({ rules: [] }, [target]),
    input({ ...protection, tags: [] }, [target]),
    input(protection, [target, incomplete]),
    input(protection, [target, line("bad", "1.001")]),
  ])
    expect(runCartTransform(raw)).toEqual({ operations: [] });
});

it("excludes sellingPlanAllocation lines from transform targeting and ignores CustomProduct lines", () => {
  const manifest = compile([
    {
      type: "lines_merge",
      parentVariantId: "parent",
      title: "Pair",
      discountPercent: 10,
      components: [{ variantId: "sub", quantity: 1 }],
    },
    {
      type: "line_update",
      variantId: "protection",
      pricing: { percentOfEligibleSubtotalBps: 500 },
    },
  ]);
  const subLine = {
    ...line("sub", "20.00"),
    sellingPlanAllocation: { sellingPlan: { id: "gid://shopify/SellingPlan/1" } },
  };
  const customLine = {
    id: "custom-1",
    quantity: 1,
    cost: {
      amountPerQuantity: { amount: "10.00", currencyCode: "USD" },
      totalAmount: { amount: "10.00", currencyCode: "USD" },
    },
    merchandise: { __typename: "CustomProduct" },
  };
  const result = runCartTransform({
    cart: { lines: [subLine, customLine, line("protection", "5.00")] },
    cartTransform: { metafield: { jsonValue: manifest } },
  });
  // subLine must not be merged because it has a selling plan, while protection still updates
  // to 5% of $20.00 = $1.00 (CustomProduct ignored without killing protection).
  expect(result).toEqual({
    operations: [{ lineUpdate: { cartLineId: "protection", price: price("1.00") } }],
  });
});
