import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConvertKernelWasm } from "@archwayai/convert-rules-engine";
import {
  compileCartTransformManifest as compile,
  parseCartTransformManifest as parse,
  evaluateCartTransform,
  runShopifyCartTransformFunction,
  signedCartTransformDigest,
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
/** Monetary rules are minor units of one currency, so their manifests and carts name it. */
const usd = (rules: readonly CartTransformRule[]) => compile({ currencyCode: "USD", rules });
const evaluate = (rule: CartTransformRule, lines: ReturnType<typeof line>[]) =>
  runShopifyCartTransformFunction({ manifest: usd([rule]), cart: { currencyCode: "USD", lines } });

it("compiles the complete query tag set and rejects corrupt configurations", () => {
  const manifest = usd([merge, update]);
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
  const result = evaluateCartTransform(usd([merge]), { currencyCode: "USD", lines }, kernel);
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
  expect(
    evaluateCartTransform(usd([merge]), { currencyCode: "USD", lines: lines.toReversed() }),
  ).toEqual(result);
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
  // A parent discounted below its fixed components is skipped, never an aborted run (H-11).
  expect(evaluate(rule, [line("p", 99)])).toEqual({ operations: [] });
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
  // A cart in another currency fails closed instead of pricing JPY amounts as USD.
  expect(run(500, "USD")).toEqual({ operations: [] });
  expect(() => run(Number.MAX_SAFE_INTEGER + 1)).toThrow();
});

describe("monetary cart transform rules are bound to one currency (H-1)", () => {
  const MONETARY: readonly CartTransformRule[] = [
    merge,
    update,
    { ...update, pricing: { tiers: [{ minSubtotalCents: 0, priceCents: 100 }] } },
    {
      type: "line_expand",
      parentVariantId: "p",
      components: [
        { merchandiseId: "a", quantity: 1, fixedUnitPriceCents: 100 },
        { merchandiseId: "b", quantity: 1, weightBps: 10000 },
      ],
    },
  ];
  const percentOnly: readonly CartTransformRule[] = [
    { ...merge, fixedBundlePriceCents: undefined, discountPercent: 10 },
    { ...update, pricing: { percentOfEligibleSubtotalBps: 250 } },
    {
      type: "line_expand",
      parentVariantId: "p",
      components: [{ merchandiseId: "a", quantity: 1, weightBps: 10000 }],
    },
  ];
  const sign = (body: Record<string, unknown>) => ({
    ...body,
    digest: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
  });

  it("refuses to compile or parse monetary rules without a currencyCode", () => {
    for (const rule of MONETARY) {
      expect(() => compile([rule]), rule.type).toThrow(/currencyCode/);
      expect(() => compile({ rules: [rule] }), rule.type).toThrow(/currencyCode/);
      const { currencyCode: _usd, digest: _digest, ...unsigned } = usd([rule]);
      expect(() => parse(sign(unsigned)), rule.type).toThrow(/currencyCode/);
      expect(parse(usd([rule]))).toEqual(usd([rule]));
    }
  });

  it("still recognizes a pre-currency manifest as Convert's own, without ever evaluating it", () => {
    for (const rule of MONETARY) {
      const { currencyCode: _usd, digest: _digest, ...unsigned } = usd([rule]);
      const legacy = sign(unsigned);
      expect(signedCartTransformDigest(legacy), rule.type).toBe(legacy.digest);
      expect(signedCartTransformDigest(JSON.stringify(legacy)), rule.type).toBe(legacy.digest);
      expect(() => signedCartTransformDigest({ ...legacy, digest: "0".repeat(64) })).toThrow();
      const lines = [
        line("extra", 700),
        line("paid", 100000),
        { ...line("set", 1000), productId: "p" },
      ];
      expect(() => evaluateCartTransform(legacy as never, { currencyCode: "USD", lines })).toThrow(
        /currencyCode/,
      );
    }
  });

  it.each(["KRW", "VND", "JPY", "EUR"])(
    "fails closed when a USD manifest meets a %s cart",
    (code) => {
      const lines = [
        line("extra", 700),
        line("paid", 100000),
        { ...line("set", 1000), productId: "p" },
      ];
      for (const rule of MONETARY) {
        const manifest = usd([rule]);
        expect(evaluateCartTransform(manifest, { currencyCode: code, lines })).toEqual({
          operations: [],
        });
        expect(evaluateCartTransform(manifest, { lines })).toEqual({ operations: [] });
      }
    },
  );

  it("keeps percentage-only rules currency-invariant, with or without a currencyCode", () => {
    const manifest = compile(percentOnly);
    expect(manifest.currencyCode).toBeUndefined();
    const lines = [line("extra", 70000), line("paid", 10000000), line("p", 50000)];
    for (const currencyCode of [undefined, "KRW", "USD"]) {
      const result = evaluateCartTransform(manifest, {
        ...(currencyCode ? { currencyCode } : {}),
        lines,
      });
      expect(result.operations.length, String(currencyCode)).toBeGreaterThan(0);
    }
  });
});

describe("a failing line_expand never aborts unrelated transforms (H-11)", () => {
  const protection = { ...update, excludedTags: [], excludedVariantIds: [] } as const;
  const underwater = {
    type: "line_expand",
    parentVariantId: "p",
    components: [{ merchandiseId: "a", quantity: 1, fixedUnitPriceCents: 1000 }],
  } as const;
  const tooMany = {
    type: "line_expand",
    parentVariantId: "q",
    components: Array.from({ length: 100 }, (_, i) => ({
      merchandiseId: `m${i}`,
      quantity: 2,
      weightBps: 100,
    })),
  } as const;

  it.each([
    ["a parent discounted below its fixed components", underwater, line("p", 500)],
    ["more than 150 expanded items", tooMany, line("q", 101)],
  ])("skips %s and still prices shipping protection", async (_label, rule, parent) => {
    const kernel = await loadConvertKernelWasm(undefined, "wasm");
    const lines = [line("extra", 700), parent];
    const result = evaluateCartTransform(
      usd([rule, protection]),
      { currencyCode: "USD", lines },
      kernel,
    );
    expect(kernel.telemetry.fallbackCalls).toBe(0);
    expect(result.operations).toHaveLength(1);
    expect(result.operations[0]).toMatchObject({ lineUpdate: { cartLineId: "extra" } });
  });
});
