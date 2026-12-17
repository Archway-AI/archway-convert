import { rulesCases } from "./evaluator-cases.ts";
import { bucketCases } from "./bucketing-cases.ts";
import { validateRulesetAst, validateExperimentVariants } from "../src/index.ts";

import { readFileSync, readdirSync } from "node:fs";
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
  RuleAction,
  Condition,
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
  const examples = new URL("../../../examples/", import.meta.url);
  const profiles = readdirSync(examples).filter((name) =>
    name.endsWith("-pilot.convert-profile.json"),
  );
  expect(profiles).toHaveLength(1);
  const pilot = JSON.parse(readFileSync(new URL(profiles[0]!, examples), "utf8")) as {
    rulesets: Ruleset[];
    experiments: (ExperimentDefinition & { key: string })[];
  };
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

const offer = { type: "static_variants", variantIds: ["offered"] } as const;
function withConditions(conditions: readonly Condition[], action: RuleAction = offer): Ruleset {
  return {
    id: "window",
    version: 1,
    name: "window",
    enabled: true,
    rules: [{ id: "rule", match: "all", conditions, action }],
  };
}
const context: EvaluationContext = { cart: { ...cart, subtotalCents: 303 } };

it("compares exclusive ISO windows by instant and rejects malformed dates or missing clocks", () => {
  const ruleset = withConditions([
    {
      type: "date_window",
      afterIso: "2024-02-29T00:00:00Z",
      beforeIso: "2024-03-01",
    },
  ]);
  for (const nowIso of ["2024-02-28T21:30:00-03:00", "2024-02-29T00:00:00.000000001Z"]) {
    expect(checkRules(ruleset, { ...context, nowIso }).matchedRuleIds).toEqual(["rule"]);
  }
  for (const nowIso of [
    undefined,
    "invalid",
    "2024-02-29T00:00:00",
    "2024-02-29",
    "2024-02-29T23:00:00-01:00",
  ]) {
    expect(checkRules(ruleset, { ...context, nowIso }).matchedRuleIds).toEqual([]);
  }
  for (const nowIso of ["2023-02-29", "2024-02-30T01:00:00Z", "2024-01-01T00:00:00+24:00"]) {
    expect(
      checkRules(withConditions([{ type: "date_window" }]), { ...context, nowIso }).matchedRuleIds,
    ).toEqual([]);
  }
  expect(
    checkRules(withConditions([{ type: "date_window", afterIso: "bad" }]), {
      ...context,
      nowIso: "2024-01-01",
    }).matchedRuleIds,
  ).toEqual([]);
});

it("matches cart attributes, scoped totals and customer spend, then filters price before limiting", () => {
  const scope = { requiredTag: "sale", requiredCollectionId: "c" };
  const binding = {
    mode: "requires_configuration",
    requiredKeys: ["name"],
    optionalKeys: ["color"],
    configuratorFlowKey: "configure",
    presetKey: "base",
    missingPolicy: "hide",
  } as const;
  const ruleset = withConditions(
    [
      { type: "cart_attribute", key: "gift", operator: "in", values: ["yes", "true"] },
      { type: "customer_total_spent", minCents: 500, maxCents: 500 },
      { type: "scoped_cart_quantity", ...scope, min: 3, max: 3 },
      { type: "scoped_cart_subtotal", ...scope, minCents: 303, maxCents: 303 },
    ],
    {
      type: "collection_filter",
      collectionId: "c",
      minPriceCents: 50,
      maxPriceCents: 100,
      sortBy: "price_asc",
      limit: 3,
      attributeBinding: binding,
    },
  );
  const input = {
    cart: {
      ...cart,
      subtotalCents: 909,
      lines: [
        { ...line, tags: ["sale"], collectionIds: ["c"] },
        { ...line, lineId: "b", tags: ["sale"] },
        { ...line, lineId: "c", collectionIds: ["c"] },
      ],
    },
    cartAttributes: [{ key: "gift", value: "yes" }],
    customer: { totalSpentCents: 500 },
    catalog: [101, 49, 100, 50].map((priceCents) => ({
      priceCents,
      variantId: String(priceCents),
      productId: "p",
      available: true,
      collectionIds: ["c"],
    })),
  };
  const result = checkRules(ruleset, input);
  expect(result.candidates.map((c) => c.variantId)).toEqual(["50", "100"]);
  expect(result.candidates.map((c) => c.attributeBinding)).toEqual([binding, binding]);
  for (const change of [
    { customer: {} },
    { customer: { totalSpentCents: 501 } },
    { cartAttributes: [] },
    { cart: context.cart },
  ]) {
    expect(checkRules(ruleset, { ...input, ...change }).matchedRuleIds).toEqual([]);
  }
});

it("compares discount codes with ASCII folding and respects missing codes", () => {
  const applied = { ...context, appliedDiscountCodes: ["SAVE", "ä"] };
  const ruleset = withConditions([
    { type: "discount_code", operator: "exists" },
    { type: "discount_code", operator: "in", codes: ["save"] },
    { type: "discount_code", operator: "not_in", codes: ["Ä", "none"] },
  ]);
  expect(checkRules(ruleset, applied).matchedRuleIds).toEqual(["rule"]);
  expect(checkRules(ruleset, context).matchedRuleIds).toEqual([]);
  const missing = withConditions([{ type: "discount_code", operator: "not_exists" }]);
  expect(checkRules(missing, context).matchedRuleIds).toEqual(["rule"]);
  expect(checkRules(missing, applied).matchedRuleIds).toEqual([]);
});

it("suppresses even a filled result set and skips subsequent rules and fallback", () => {
  const ruleset = withConditions([]);
  const result = checkRules(
    {
      ...ruleset,
      maxResults: 1,
      rules: [
        ...ruleset.rules,
        { id: "hide", match: "all", conditions: [], action: { type: "no_products" } },
        { id: "late", match: "all", conditions: [], action: offer },
      ],
      fallbackAction: offer,
    },
    context,
  );
  expect(result).toMatchObject({
    matchedRuleIds: ["rule", "hide"],
    candidates: [],
    usedFallback: false,
  });
});

it("preserves binding metadata across every candidate source including fallback", () => {
  const attributeBinding = { mode: "inherit_from_cart", requiredKeys: ["color"] } as const;
  const actions: RuleAction[] = [
    { ...offer, attributeBinding },
    { type: "copurchase", attributeBinding },
    {
      type: "variant_upgrade",
      upgrades: [{ fromVariantId: line.variantId, toVariantId: "new" }],
      attributeBinding,
    },
  ];
  for (const fallbackAction of actions) {
    const result = checkRules(
      { ...withConditions([]), rules: [], fallbackAction },
      {
        ...context,
        copurchaseEdges: [
          {
            sourceProductId: line.productId,
            targetProductId: "next",
            targetVariantId: "new",
            confidence: 1,
            support: 1,
            cooccurrenceCount: 1,
            lift: 1,
          },
        ],
      },
    );
    expect(result.candidates[0]?.attributeBinding).toEqual(attributeBinding);
  }
});

it("reports the same new AST validation errors in either backend", () => {
  const ruleset = withConditions(
    [
      { type: "discount_code", operator: "not_in" },
      { type: "cart_attribute", key: "gift", operator: "equals" },
      { type: "scoped_cart_subtotal" },
      { type: "scoped_cart_quantity", min: 4, max: 1 },
      { type: "customer_total_spent", minCents: 9, maxCents: 1 },
    ],
    { type: "collection_filter", collectionId: "c", maxPriceCents: 1, minPriceCents: 2 },
  );
  expect(validateRulesetAst(ruleset)).toHaveLength(6);
  checkError((kernel) => evaluateRulesetWasm(kernel, ruleset, context));

  const badNumeric = withConditions(
    [
      { type: "customer_total_spent", minCents: -1 },
      { type: "scoped_cart_subtotal", minCents: 10.5 },
      { type: "scoped_cart_quantity", max: -2 },
    ],
    { type: "collection_filter", collectionId: "c", minPriceCents: -5 },
  );
  expect(validateRulesetAst(badNumeric)).toHaveLength(4);
  checkError((kernel) => evaluateRulesetWasm(kernel, badNumeric, context));
});
