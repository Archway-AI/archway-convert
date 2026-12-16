import { rulesCases } from "./evaluator-cases.ts";
import { bucketCases } from "./bucketing-cases.ts";
import { validateRulesetAst, validateExperimentVariants } from "../src/index.ts";

import { readFileSync } from "node:fs";
import { expect, it, afterAll } from "vitest";
import {
  loadConvertKernelWasm,
  evaluateRulesetWasm,
  assignExperimentBucketWasm,
  evaluateDiscountsWasm,
  computeExperimentLiftWasm,
} from "../src/wasm-loader.ts";
import type {
  Ruleset,
  ExperimentDefinition,
  EvaluationContext,
  BucketAssignment,
  BucketAssignmentInput,
} from "../src/types.ts";

const wasm = await loadConvertKernelWasm(undefined, "wasm");
const ts = await loadConvertKernelWasm(undefined, "ts");
const rejected = await loadConvertKernelWasm(undefined, "wasm");
afterAll(() => {
  expect(wasm.backend).toBe("wasm");
  expect(wasm.kernelVersion).toBe(1n);
  expect(wasm.loadError).toBeUndefined();
  expect(ts.backend).toBe("ts");
  expect(ts.kernelVersion).toBeNull();
  expect(ts.loadError).toBeUndefined();
  const { wasmEntries, wasmSuccesses, fallbackCalls } = wasm.telemetry;
  expect(rejected.telemetry.fallbackCalls).toBe(0);
  expect(wasmSuccesses).toBe(wasmEntries);
  expect(fallbackCalls).toBe(0);
});

function checkRules(ruleset: Ruleset, context: EvaluationContext) {
  const entries = wasm.telemetry.wasmEntries;
  const actual = evaluateRulesetWasm(wasm, ruleset, context);
  expect(wasm.telemetry.wasmEntries).toBe(entries + 1);
  const expected = evaluateRulesetWasm(ts, ruleset, context);
  expect({ ...actual, evaluationTimeMs: 0 }).toStrictEqual({ ...expected, evaluationTimeMs: 0 });
  return actual;
}
function checkBucket(input: BucketAssignmentInput) {
  let expected: BucketAssignment;
  try {
    expected = assignExperimentBucketWasm(ts, input);
  } catch (error) {
    expect(() => assignExperimentBucketWasm(rejected, input)).toThrowError(error as Error);
    throw error;
  }
  const before = wasm.telemetry.wasmEntries;
  const actual = assignExperimentBucketWasm(wasm, input);
  expect(wasm.telemetry.wasmEntries).toBe(before + 1);
  expect(actual).toStrictEqual(expected);
  return actual;
}

const line = { lineId: "a", productId: "book", variantId: "v", quantity: 3, unitPriceCents: 101 };
const cart = { currencyCode: "USD", lines: [line] };
it("matches every pilot ruleset and experiment", () => {
  const pilot = JSON.parse(
    readFileSync(
      new URL("../../../examples/magic-story-pilot.convert-profile.json", import.meta.url),
      "utf8",
    ),
  ) as { rulesets: Ruleset[]; experiments: (ExperimentDefinition & { key: string })[] };
  expect(pilot.rulesets.length).toBeGreaterThan(0);
  for (const ruleset of pilot.rulesets) {
    checkRules(ruleset, { cart: { ...cart, subtotalCents: 0, lines: [] } });
    const populated = checkRules(ruleset, {
      catalog: [
        {
          productId: "catalog",
          variantId: "available",
          priceCents: 100,
          available: true,
          collectionIds: ["col_personalized_bestsellers"],
        },
      ],
      copurchaseEdges: [
        {
          sourceProductId: line.productId,
          targetProductId: "p",
          targetVariantId: "edge",
          confidence: 0.7,
          support: 0.5,
          cooccurrenceCount: 20,
          lift: 1.3,
        },
      ],
      countryCode: "US",
      cart: {
        ...cart,
        subtotalCents: 7500,
        lines: [
          {
            ...line,
            variantId: "gid://shopify/ProductVariant/1000000002",
            tags: ["softcover"],
            attributes: [{ key: "Character", value: "test" }],
          },
        ],
      },
    });
    expect(populated.candidates.length).toBeGreaterThan(0);
    expect(populated.usedFallback).toBe(false);
  }
  expect(pilot.experiments.length).toBeGreaterThan(0);
  for (const experiment of pilot.experiments)
    checkBucket({
      experiment: { ...experiment, experimentId: experiment.key },
      tenantId: "test",
      tenantSecret: "fixture",
      subjectToken: "一",
    });
});

it("reconciles cents and discounts cheapest units", () => {
  const split = {
    ...cart,
    lines: [line, { ...line, lineId: "b", quantity: 1, unitPriceCents: 51 }],
  };
  const discount = {
    type: "tiered_spend",
    currencyCode: "USD",
    tiers: [
      { thresholdCents: 100, percentOff: 10 },
      { thresholdCents: 350, fixedCentsOff: 101 },
    ],
  } as const;
  const result = evaluateDiscountsWasm(wasm, { cart: split, discount });
  expect(result.totalDiscountCents).toBe(101);
  expect(result.allocations.map((a) => a.discountCents).toSorted((a, b) => a - b)).toEqual([
    15, 86,
  ]);
  expect(
    evaluateDiscountsWasm(wasm, { cart, discount: { ...discount, currencyCode: "CAD" } }).reason,
  ).toBe("currency_mismatch");
  expect(
    evaluateDiscountsWasm(wasm, {
      cart: split,
      discount: {
        type: "bxgy",
        currencyCode: "USD",
        buyQuantity: 2,
        getQuantity: 1,
        percentOff: 50,
      },
    }).allocations,
  ).toEqual([{ lineId: "b", discountCents: 26 }]);
  expect(
    evaluateDiscountsWasm(wasm, {
      cart,
      discount: { type: "bundle", currencyCode: "USD", quantity: 3, fixedPriceCents: 200 },
    }).totalDiscountCents,
  ).toBe(103);
});
it("adds a gift once and discounts it in full", () => {
  const gift = { variantId: "g", quantity: 1, customAttributes: [{ key: "gift", value: "yes" }] };
  const discount = { type: "free_gwp", currencyCode: "USD", thresholdCents: 300, gift } as const;
  expect(evaluateDiscountsWasm(wasm, { cart, discount }).autoAddGifts).toEqual([gift]);
  expect(
    evaluateDiscountsWasm(wasm, {
      cart: {
        ...cart,
        lines: [line, { ...line, ...gift, attributes: gift.customAttributes, lineId: "gift" }],
      },
      discount,
    }),
  ).toMatchObject({ autoAddGifts: [], allocations: [{ lineId: "gift", discountCents: 101 }] });
});
it("computes treatment effects, two-sided probability and sample imbalance", () => {
  const control = {
    variantKey: "a",
    exposures: 1000,
    orders: 100,
    accepts: 20,
    revenueCents: 100000,
  };
  const treatment = {
    variantKey: "b",
    exposures: 1000,
    orders: 150,
    accepts: 45,
    revenueCents: 180000,
  };
  const result = computeExperimentLiftWasm(wasm, { control, treatments: [treatment] });
  expect(result.srmDetected).toBe(false);
  expect(result.treatments[0]).toMatchObject({
    checkoutCompletionRate: 0.15,
    attachRate: 0.3,
    aovCents: 1200,
    rpsCents: 180,
    aovLiftCents: 200,
    rpsLiftCents: 80,
    isStatisticallySignificant: true,
  });
  expect(result.treatments[0]?.pValue).toBeCloseTo(0.00072323, 7);
  expect(
    computeExperimentLiftWasm(wasm, {
      control: { ...control, weight: 20 },
      treatments: [{ ...treatment, weight: 80 }],
    }).srmDetected,
  ).toBe(true);
});
it("only falls back on unavailable WASM in auto mode", async () => {
  const bad = new Uint8Array([0]);
  await expect(loadConvertKernelWasm(bad, "wasm")).rejects.toThrow();
  const auto = await loadConvertKernelWasm(bad);
  expect(
    evaluateRulesetWasm(
      auto,
      { id: "x", version: 1, name: "x", enabled: true, rules: [] },
      { cart: { ...cart, subtotalCents: 303 } },
    ).candidates,
  ).toEqual([]);
  expect(auto.telemetry.fallbackCalls).toBe(1);
});

function checkError(run: (kernel: typeof wasm) => unknown) {
  let message: string | undefined;
  try {
    run(ts);
  } catch (error) {
    if (error instanceof Error) message = error.message;
  }
  expect(message).toBeDefined();
  expect(() => run(rejected)).toThrowError(new Error(message));
}
rulesCases({
  evaluateRuleset: checkRules,
  validateRulesetAst(ruleset) {
    const errors = validateRulesetAst(ruleset);
    if (errors.length)
      checkError((k) => evaluateRulesetWasm(k, ruleset, { cart: { ...cart, subtotalCents: 303 } }));
    return errors;
  },
});
bucketCases({
  assignExperimentBucket: checkBucket,
  computeBucket(tenantSecret, tenantId, experimentId, subjectToken) {
    const input: BucketAssignmentInput = {
      tenantSecret,
      tenantId,
      subjectToken,
      experiment: {
        experimentId,
        status: "running",
        variants: [{ variantKey: "a", isHoldout: true, weight: 100 }],
      },
    };
    const result = checkBucket(input);
    if (!result.assigned) throw new Error(result.reason);
    return result.bucket;
  },
  validateExperimentVariants(variants) {
    const errors = validateExperimentVariants(variants);
    if (errors.length)
      checkError((k) =>
        assignExperimentBucketWasm(k, {
          tenantSecret: "test",
          tenantId: "t",
          subjectToken: "s",
          experiment: { experimentId: "e", status: "running", variants },
        }),
      );
    return errors;
  },
});
it("exposes a standalone ABI and returns a recoverable error for invalid JSON", async () => {
  const bytes = readFileSync(new URL("../wasm/convert_kernel.wasm", import.meta.url));
  const { module, instance } = await WebAssembly.instantiate(bytes);
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  const abi = instance.exports as {
    kernel_version: () => bigint;
    alloc: (size: number) => number;
    dealloc: (ptr: number, len: number) => void;
    eval_ruleset_json: (ptr: number, len: number) => bigint;
    memory: WebAssembly.Memory;
  };
  expect(abi.kernel_version()).toBe(1n);
  const ptr = abi.alloc(1);
  new Uint8Array(abi.memory.buffer)[ptr] = 123;
  const packed = abi.eval_ruleset_json(ptr, 1);
  abi.dealloc(ptr, 1);
  const start = Number(packed >> 32n),
    len = Number(packed & 0xffffffffn);
  const json = new TextDecoder().decode(new Uint8Array(abi.memory.buffer, start, len));
  abi.dealloc(start, len);
  expect(JSON.parse(json)).toEqual({ error: "invalid_json" });
});

it("rejects unsafe monetary inputs and results without falling back", () => {
  const discount = {
    type: "tiered_spend",
    currencyCode: "USD",
    tiers: [{ thresholdCents: 0, percentOff: 100 }],
  } as const;
  for (const unitPriceCents of [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER]) {
    expect(() =>
      evaluateDiscountsWasm(rejected, {
        cart: { ...cart, lines: [{ ...line, unitPriceCents }] },
        discount,
      }),
    ).toThrow(/safe integer/);
  }
  expect(rejected.telemetry.fallbackCalls).toBe(0);
});

it("preserves UTF-16 ties across all catalog rankings and filters before limiting", () => {
  const catalog = ["v", "\uE000", "😀", "a"].map((variantId) => ({
    variantId,
    productId: variantId,
    priceCents: 1,
    available: variantId !== "a",
    collectionIds: ["c"],
  }));
  for (const sortBy of ["bestselling", "price_asc", "price_desc", "manual"] as const) {
    for (const includeUnavailable of [true, false]) {
      const result = checkRules(
        {
          id: "catalog",
          name: "catalog",
          version: 1,
          enabled: true,
          rules: [
            {
              id: "one",
              match: "all",
              conditions: [
                { type: "cart_contains_variant", operator: "all", variantIds: ["v"] },
                {
                  type: "line_attribute",
                  scope: "all_lines",
                  key: "missing",
                  operator: "not_exists",
                },
              ],
              action: {
                type: "collection_filter",
                collectionId: "c",
                limit: 2,
                sortBy,
                includeUnavailable,
              },
            },
          ],
        },
        { cart: { ...cart, subtotalCents: 303 }, catalog },
      );
      expect(result.candidates.map((c) => c.variantId)).toEqual(
        includeUnavailable ? ["a", "😀"] : ["😀", "\uE000"],
      );
    }
  }
});

it("handles memory growth and repeated calls on the same module", () => {
  const context = { cart: { ...cart, subtotalCents: 303 } };
  for (const badge of ["📦".repeat(40000), "small"]) {
    const result = checkRules(
      {
        id: "grow",
        name: "grow",
        version: 1,
        enabled: true,
        rules: [],
        fallbackAction: { type: "static_variants", variantIds: ["item"], badge },
      },
      context,
    );
    expect(result.candidates[0]?.badge).toBe(badge);
  }
});

it("loads supplied bytes by default and keeps Rust-only operations out of TS mode", async () => {
  const bytes = readFileSync(new URL("../wasm/convert_kernel.wasm", import.meta.url));
  const auto = await loadConvertKernelWasm(Uint8Array.from(bytes).buffer);
  const discount = {
    type: "tiered_spend",
    currencyCode: "USD",
    tiers: [{ thresholdCents: 0, percentOff: 10 }],
  } as const;
  expect(evaluateDiscountsWasm(auto, { cart, discount }).totalDiscountCents).toBe(30);
  expect(auto.telemetry).toEqual({ wasmEntries: 1, wasmSuccesses: 1, fallbackCalls: 0 });
  expect(() => evaluateDiscountsWasm(ts, { cart, discount })).toThrow(/requires the WASM kernel/);
  expect(() =>
    evaluateDiscountsWasm(auto, {
      cart: { ...cart, lines: [{ ...line, quantity: -1 }] },
      discount,
    }),
  ).toThrow("invalid_line");
  expect(auto.telemetry.fallbackCalls).toBe(0);
});
