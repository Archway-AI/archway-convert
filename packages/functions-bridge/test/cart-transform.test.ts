import { expect, it } from "vitest";
import { loadConvertKernelWasm } from "@archwayai/convert-rules-engine";
import {
  compileCartTransformManifest as compile,
  parseCartTransformManifest as parse,
  evaluateCartTransform,
  runShopifyCartTransformFunction,
  type CartTransformRule,
} from "../src/index.ts";

const line = (variantId: string, unitPriceCents: number, quantity = 1) => ({
  lineId: variantId,
  variantId,
  unitPriceCents,
  quantity,
});
const merge = {
  type: "lines_merge",
  title: "Set",
  parentVariantId: "set",
  mixAndMatch: { quantity: 2, productIds: ["p"], tags: ["red"] },
  fixedBundlePriceCents: 300,
  maxBundlesPerOrder: 1,
} as const;
const update = {
  type: "line_update",
  variantId: "extra",
  excludedTags: ["skip", "red"],
  excludedVariantIds: ["gift"],
  pricing: { percentOfEligibleSubtotalBps: 250, minCents: 100, maxCents: 500 },
} as const;
const fixed = (amount: string) => ({ adjustment: { fixedPricePerUnit: { amount } } });
const evaluate = (rule: CartTransformRule, lines: ReturnType<typeof line>[]) =>
  runShopifyCartTransformFunction({ manifest: compile([rule]), cart: { lines } });

it("compiles the complete query tag set and rejects corrupt configurations", () => {
  const manifest = compile([merge, update]);
  expect(manifest.tags).toEqual(["red", "skip"]);
  expect(parse(JSON.stringify(manifest))).toEqual(manifest);
  for (const bad of [
    { tags: [] },
    { rules: [{ ...merge, title: "tampered" }, update] },
    { schemaVersion: 0 },
    { rules: [{ ...merge, discountPercent: 5 }] },
    {
      rules: [
        {
          ...update,
          pricing: {
            tiers: [
              { minSubtotalCents: 5, priceCents: 2 },
              { minSubtotalCents: 5, priceCents: 1 },
            ],
          },
        },
      ],
    },
  ])
    expect(() => parse({ ...manifest, ...bad })).toThrow();
  expect(() =>
    compile([
      {
        type: "line_expand",
        parentVariantId: "p",
        components: [{ merchandiseId: "c", quantity: 1, weightBps: 1 }],
      },
    ]),
  ).toThrow();
});
it("calls WASM, merges by product or tag, omits conflicting and private attributes and respects caps", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const lines = [
    {
      ...line("b", 100, 3),
      tags: ["red"],
      attributes: [
        { key: "color", value: "blue" },
        { key: "_private", value: "x" },
      ],
    },
    {
      ...line("a", 300),
      productId: "p",
      attributes: [
        { key: "color", value: "red" },
        { key: "size", value: "M" },
      ],
    },
    line("c", 600),
  ];
  const result = evaluateCartTransform(compile([merge]), { lines }, kernel);
  expect(kernel.telemetry).toEqual({ wasmEntries: 1, wasmSuccesses: 1, fallbackCalls: 0 });
  expect(result).toEqual({
    operations: [
      {
        linesMerge: {
          parentVariantId: "set",
          title: "Set",
          attributes: [{ key: "size", value: "M" }],
          cartLines: [
            { cartLineId: "a", quantity: 1 },
            { cartLineId: "b", quantity: 1 },
          ],
          price: { percentageDecrease: { value: "25" } },
        },
      },
    ],
  });
  expect(evaluateCartTransform(compile([merge]), { lines: lines.toReversed() })).toEqual(result);
});
it("allocates weighted residual after fixed units and splits a nondivisible component", () => {
  const rule = {
    type: "line_expand",
    parentVariantId: "p",
    components: [
      { merchandiseId: "a", quantity: 1, fixedUnitPriceCents: 100 },
      { merchandiseId: "b", quantity: 2, weightBps: 5000 },
      { merchandiseId: "c", quantity: 1, weightBps: 5000 },
    ],
  } as const;
  expect(evaluate(rule, [line("p", 201)])).toEqual({
    operations: [
      {
        lineExpand: {
          cartLineId: "p",
          expandedCartItems: [
            { merchandiseId: "a", quantity: 1, price: fixed("1.00") },
            { merchandiseId: "b", quantity: 1, price: fixed("0.25") },
            { merchandiseId: "b", quantity: 1, price: fixed("0.26") },
            { merchandiseId: "c", quantity: 1, price: fixed("0.50") },
          ],
        },
      },
    ],
  });
  expect(() => evaluate(rule, [line("p", 99)])).toThrow(/invalid_cart_transform/);
});
it.each([
  [1, "1.00"],
  [6020, "1.51"],
  [100000, "5.00"],
] as const)("clamps and rounds eligible subtotal %i", (total, amount) => {
  const lines = [
    line("extra", 700),
    line("gift", 5000),
    { ...line("x", 4500), tags: ["skip"] },
    { ...line("paid", 100000), totalCents: total },
  ];
  expect(evaluate(update, lines)).toEqual({
    operations: [{ lineUpdate: { cartLineId: "extra", price: fixed(amount) } }],
  });
});
it("selects the highest reached tier, observes currency precision and rejects unsafe money", () => {
  const manifest = compile({
    currencyCode: "JPY",
    rules: [
      {
        ...update,
        pricing: {
          tiers: [
            { minSubtotalCents: 100, priceCents: 5 },
            { minSubtotalCents: 500, priceCents: 10 },
          ],
        },
      },
    ],
  });
  const run = (amount: number, currencyCode = "JPY") =>
    evaluateCartTransform(manifest, {
      currencyCode,
      lines: [line("extra", 500), line("paid", amount)],
    });
  expect(run(99)).toEqual({ operations: [] });
  expect(run(500)).toEqual({
    operations: [{ lineUpdate: { cartLineId: "extra", price: fixed("10") } }],
  });
  expect(() => run(100, "USD")).toThrow(/currency/);
  expect(() => run(Number.MAX_SAFE_INTEGER + 1)).toThrow();
});
