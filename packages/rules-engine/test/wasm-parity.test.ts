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

it("reevaluates each cart and detects edits under the same ruleset ID and version", async () => {
  const variants = ["first"];
  const ruleset: Ruleset = {
    id: "mutable",
    version: 1,
    name: "mutable",
    enabled: true,
    rules: [
      {
        id: "threshold",
        match: "all",
        conditions: [{ type: "cart_subtotal", minCents: 100 }],
        action: { type: "static_variants", variantIds: variants },
      },
    ],
    fallbackAction: { type: "static_variants", variantIds: ["fallback"] },
  };
  const above = { cart: { ...cart, subtotalCents: 100 } };
  const below = { cart: { ...cart, subtotalCents: 99 } };
  expect(checkRules(ruleset, above).candidates[0]?.variantId).toBe("first");
  expect(checkRules(ruleset, below).usedFallback).toBe(true);
  variants[0] = "other";
  expect(checkRules(ruleset, above).candidates[0]?.variantId).toBe("other");
  const isolated = await loadConvertKernelWasm(undefined, "wasm");
  expect(evaluateRulesetWasm(isolated, ruleset, above).candidates[0]?.variantId).toBe("other");
  expect(() => evaluateRulesetWasm(isolated, { ...ruleset, maxResults: 0 }, above)).toThrow(
    /maxResults/,
  );
  expect(() =>
    evaluateRulesetWasm(isolated, ruleset, { cart: { ...cart, subtotalCents: -1 } }),
  ).toThrow(/subtotalCents/);
  variants[0] = "first";
  expect(checkRules(ruleset, above).candidates[0]?.variantId).toBe("first");
});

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
  function evaluate(input: string) {
    const encoded = new TextEncoder().encode(input);
    const ptr = abi.alloc(encoded.length);
    new Uint8Array(abi.memory.buffer, ptr, encoded.length).set(encoded);
    const packed = abi.eval_ruleset_json(ptr, encoded.length);
    abi.dealloc(ptr, encoded.length);
    const start = Number(packed >> 32n),
      len = Number(packed & 0xffffffffn);
    const json = new TextDecoder().decode(new Uint8Array(abi.memory.buffer, start, len));
    abi.dealloc(start, len);
    return JSON.parse(json) as unknown;
  }
  expect(evaluate("{")).toEqual({ error: "invalid_json" });
  const ruleset = { id: 'rs,"context":', enabled: true, rules: [] };
  const context = { cart: { ...cart, subtotalCents: 99 } };
  const request = JSON.stringify({ ruleset, context });
  const expected = evaluate(request);
  expect(expected).toMatchObject({ rulesetId: ruleset.id });
  expect(evaluate(request.slice(0, -1))).toEqual({ error: "invalid_json" });
  expect(evaluate(request + "{}")).toEqual({ error: "invalid_json" });
  expect(evaluate(JSON.stringify({ context, ruleset }))).toEqual(expected);
  expect(evaluate(JSON.stringify({ ruleset, context, extra: true }))).toEqual(expected);
  expect(evaluate(request)).toEqual(expected);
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
  // A malformed bound is a configuration error in both backends, never a silent non-match.
  for (const window of [{ afterIso: "bad" }, { beforeIso: "2024-02-30" }]) {
    const ruleset = withConditions([{ type: "date_window", ...window }]);
    expect(validateRulesetAst(ruleset)).toEqual([
      `rules[0].conditions[0]: ${Object.keys(window)[0]} must be an ISO date or zoned timestamp`,
    ]);
    checkError((kernel) =>
      evaluateRulesetWasm(kernel, ruleset, { ...context, nowIso: "2024-01-01" }),
    );
  }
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

const field = { namespace: "offers", key: "related" };
const references = { type: "metafield_references", ...field } as const;
const item = { productId: "p", variantId: "v", available: true, priceCents: 50, collectionIds: [] };

it("uses the first exact metafield on each line and applies line scopes", () => {
  const input = {
    cart: {
      ...context.cart,
      lines: [
        {
          ...line,
          metafields: [
            { ...field, namespace: "other", value: "wrong" },
            { ...field, value: "first", type: "single_line_text_field" },
            { ...field, value: "last" },
          ],
        },
        { ...line, lineId: "b", variantId: "b" },
      ],
    },
  };
  const condition = {
    type: "product_metafield",
    ...field,
    operator: "equals",
    value: "first",
  } as const;
  expect(
    checkRules(
      withConditions([
        condition,
        { ...condition, scope: "no_line", value: "last" },
        { ...condition, operator: "not_exists" },
      ]),
      input,
    ).matchedRuleIds,
  ).toEqual(["rule"]);
  expect(
    checkRules(withConditions([{ ...condition, scope: "all_lines" }]), input).matchedRuleIds,
  ).toEqual([]);
});

it("distinguishes zero, missing inventory and catalog precedence under both scopes", () => {
  const input = {
    cart: {
      ...context.cart,
      lines: [
        { ...line, inventoryQuantity: 0 },
        { ...line, variantId: "b", inventoryQuantity: 5 },
      ],
    },
    catalog: [
      { ...item, inventoryQuantity: 5 },
      { ...item, variantId: "unknown" },
    ],
  };
  const all = { type: "inventory_level", min: 5, max: 5, scope: "all_matching" } as const;
  expect(
    checkRules(
      withConditions([
        { ...all, variantIds: ["v", "b"] },
        { type: "inventory_level", max: 0 },
        { type: "inventory_level", min: 5, variantIds: ["missing", "b"] },
      ]),
      input,
    ).matchedRuleIds,
  ).toEqual(["rule"]);
  for (const condition of [
    all,
    { ...all, variantIds: ["v", "missing"] },
    { ...all, min: 0, variantIds: ["unknown"] },
  ]) {
    expect(checkRules(withConditions([condition]), input).matchedRuleIds).toEqual([]);
  }
  const byId = withConditions([{ ...all, min: 0, variantIds: ["v"] }]);
  expect(checkRules(byId, { ...input, catalog: [item] }).matchedRuleIds).toEqual([]);
  expect(
    checkRules(withConditions([all]), { cart: { ...context.cart, lines: [] } }).matchedRuleIds,
  ).toEqual([]);
});

it("ranks distinct eligible variants across malformed, mixed and single references", () => {
  const action = {
    ...references,
    limit: 2,
    badge: "Related",
    attributeBinding: { mode: "static" },
    customAttributes: [{ key: "source", value: "related" }],
    copyOverride: { heading: "{{cart.currency}}" },
  } as const;
  const input = {
    cart: {
      ...context.cart,
      lines: [
        {
          ...line,
          metafields: [
            { ...field, value: "[broken" },
            { ...field, key: "different", value: "wrong" },
            { ...field, value: '[null,42,{},false,"","  ","v","offered","sold","x","x"]' },
          ],
        },
        {
          ...line,
          lineId: "b",
          metafields: [
            { ...field, value: " y " },
            { ...field, value: "z" },
          ],
        },
      ],
    },
    catalog: [{ ...item, variantId: "sold", available: false }],
  };
  const base = withConditions([]);
  const result = checkRules(
    { ...base, rules: [...base.rules, { id: "refs", match: "all", conditions: [], action }] },
    input,
  );
  expect(result.candidates.slice(1)).toEqual(
    ["x", "y"].map((variantId, rank) => ({
      variantId,
      actionType: action.type,
      sourceRuleId: "refs",
      score: 1 / (rank + 1),
      badge: action.badge,
      attributeBinding: action.attributeBinding,
      customAttributes: action.customAttributes,
      copyOverride: { heading: "USD" },
    })),
  );
  const unrestricted = checkRules(
    withConditions([], { ...references, includeUnavailable: true, excludeInCart: false }),
    input,
  );
  expect(unrestricted.candidates.map((c) => c.variantId)).toEqual([
    "v",
    "offered",
    "sold",
    "x",
    "y",
    "z",
  ]);
});

it("uses UTF-16 ties for highest price and for product variants within each reference", () => {
  const input = {
    cart: {
      ...context.cart,
      lines: [
        { ...line, productId: "\ue000", metafields: [{ ...field, value: "other" }] },
        { ...line, productId: "😀", metafields: [{ ...field, value: '["p","other","p"]' }] },
      ],
    },
    catalog: [
      { ...item, productId: "other", variantId: "last", bestsellerRank: 1 },
      { ...item, variantId: "sold", bestsellerRank: 1, available: false },
      { ...item, variantId: "\ue000", bestsellerRank: 3 },
      { ...item, variantId: "😀", bestsellerRank: 3 },
      { ...item, variantId: "first", bestsellerRank: 2 },
    ],
  };
  const action = { ...references, source: "highest_value_item", referenceType: "product" } as const;
  expect(checkRules(withConditions([], action), input).candidates.map((c) => c.variantId)).toEqual([
    "first",
    "😀",
    "\ue000",
    "last",
  ]);
});

it("interpolates own metadata once and strips controls from literals, substitutions and fallbacks", () => {
  const unsafe = "<>\u0000\u0085\u202e\u200b\u2028\u2029\u{1343f}\u{e007f}";
  const copyOverride = {
    heading: `Hello${unsafe} {{ metadata.user.name-1 | guest }}`,
    subheading: `{{metadata.blank | F${unsafe}allback}} {{metadata.constructor|safe}} {{metadata.toString|own}}`,
    ctaLabel: "{{cart.item_count}} in {{ cart.currency }} {{metadata.-invalid|literal}}",
    badge: unsafe,
  };
  const result = checkRules(withConditions([], { ...offer, copyOverride }), {
    ...context,
    metadata: {
      "user.name-1": `A${unsafe}{{cart.currency}}`,
      blank: ` ${unsafe} `,
      "-invalid": "hidden",
    },
  });
  const expected = {
    heading: "Hello A{{cart.currency}}",
    subheading: "Fallback safe own",
    ctaLabel: "3 in USD {{metadata.-invalid|literal}}",
  };
  expect(result.copyOverride).toStrictEqual(expected);
  expect(result.candidates[0]?.copyOverride).toStrictEqual(expected);
});

it("caps resolved fields by Unicode scalar count and enforces the metadata key length", () => {
  const key = "_".repeat(64);
  const copyOverride = {
    heading: `{{metadata.${key}}}end`,
    badge: `{{metadata.${key}a}}`,
    ctaLabel: "{{metadata.missing}}",
  };
  const result = checkRules(withConditions([], { ...offer, copyOverride }), {
    ...context,
    metadata: { [key]: "😀".repeat(199), [key + "a"]: "ignored" },
  });
  expect(result.copyOverride).toStrictEqual({
    heading: "😀".repeat(199) + "e",
    badge: copyOverride.badge,
  });
});

it("keeps first matched copy even without candidates and clears it on suppression", () => {
  const first = { heading: "First" };
  const second = { heading: "Second" };
  const base = withConditions([], { ...offer, variantIds: ["v"], copyOverride: first });
  const ruleset: Ruleset = {
    ...base,
    maxResults: 1,
    rules: [
      ...base.rules,
      { id: "next", match: "all", conditions: [], action: { ...offer, copyOverride: second } },
    ],
  };
  const result = checkRules(ruleset, context);
  expect(result.copyOverride).toEqual(first);
  expect(result.candidates[0]?.copyOverride).toEqual(second);
  const hidden = checkRules(
    {
      ...ruleset,
      rules: [
        ...ruleset.rules,
        { id: "hide", match: "all", conditions: [], action: { type: "no_products" } },
      ],
    },
    context,
  );
  expect(hidden).not.toHaveProperty("copyOverride");
  expect(hidden.candidates).toEqual([]);
  const fallback = checkRules(
    { ...base, fallbackAction: { ...offer, copyOverride: second } },
    context,
  );
  expect(fallback.copyOverride).toEqual(first);
  expect(fallback.candidates[0]?.copyOverride).toEqual(second);
});

it("matches validation messages for metafields, inventory bounds, limits and quantities", () => {
  const invalid = withConditions(
    [
      { type: "product_metafield", namespace: " ", key: "\ufeff", operator: "in", values: [] },
      { type: "inventory_level", variantIds: [] },
      { type: "inventory_level", min: 3, max: 2 },
      { type: "inventory_level", min: -1, max: 0.5 },
    ],
    { ...references, namespace: "", key: "\t", limit: 1.5 },
  );
  expect(validateRulesetAst(invalid)).toHaveLength(11);
  checkError((kernel) => evaluateRulesetWasm(kernel, invalid, context));
  for (const inventoryQuantity of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    for (const input of [
      { cart: { ...context.cart, lines: [{ ...line, inventoryQuantity }] } },
      { ...context, catalog: [{ ...item, inventoryQuantity }] },
    ]) {
      checkError((kernel) => evaluateRulesetWasm(kernel, withConditions([]), input));
    }
  }
});

it("handles repeated blank large copy tokens in linear time across both backends", () => {
  const repeated = "{{metadata.blank}}".repeat(2000) + "ok";
  const ruleset = withConditions([], { ...offer, copyOverride: { heading: repeated } });
  for (const blankVal of ["\u200b".repeat(20_000), " ".repeat(20_000), "a".repeat(20_000)]) {
    const start = performance.now();
    const result = checkRules(ruleset, { ...context, metadata: { blank: blankVal } });
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(500);
    if (blankVal.startsWith("a")) {
      expect(result.copyOverride).toStrictEqual({ heading: "a".repeat(200) });
    } else {
      expect(result.copyOverride).toStrictEqual({ heading: "ok" });
    }
  }
});

it("rejects invalid and cross-domain condition scopes identically in TS and WASM", () => {
  const badScopes = withConditions([
    {
      type: "product_metafield",
      ...field,
      operator: "exists",
      scope: "all_matching" as unknown as "any_line",
    },
    {
      type: "line_attribute",
      key: "hero",
      operator: "exists",
      scope: "unknown_scope" as unknown as "any_line",
    },
    {
      type: "inventory_level",
      min: 1,
      scope: "no_line" as unknown as "any_matching",
    },
  ]);
  expect(validateRulesetAst(badScopes)).toEqual([
    'rules[0].conditions[0]: invalid scope "all_matching"',
    'rules[0].conditions[1]: invalid scope "unknown_scope"',
    'rules[0].conditions[2]: invalid scope "no_line"',
  ]);
  checkError((kernel) => evaluateRulesetWasm(kernel, badScopes, context));
});

it("ignores all-blank rule copyOverride, propagates fallback copyOverride, and clears on fallback no_products", () => {
  const blankCopy = { heading: "{{metadata.missing}}", badge: "<>" };
  const second = { heading: "Second" };
  const fallbackCopy = { heading: "Fallback" };

  // Rule 1 resolves to empty copy -> Rule 2's valid copy becomes top-level copyOverride
  const blankThenValid: Ruleset = {
    ...withConditions([], { ...offer, variantIds: ["v"], copyOverride: blankCopy }),
    rules: [
      {
        id: "r1",
        match: "all",
        conditions: [],
        action: { ...offer, variantIds: ["v"], copyOverride: blankCopy },
      },
      {
        id: "r2",
        match: "all",
        conditions: [],
        action: { ...offer, copyOverride: second },
      },
    ],
  };
  const rBlankThenValid = checkRules(blankThenValid, context);
  expect(rBlankThenValid.copyOverride).toStrictEqual(second);
  expect(rBlankThenValid.candidates[0]?.copyOverride).toStrictEqual(second);

  // Empty rules + fallbackAction with copyOverride populates top-level copyOverride
  const onlyFallback = checkRules(
    { ...withConditions([]), rules: [], fallbackAction: { ...offer, copyOverride: fallbackCopy } },
    context,
  );
  expect(onlyFallback.usedFallback).toBe(true);
  expect(onlyFallback.copyOverride).toStrictEqual(fallbackCopy);
  expect(onlyFallback.candidates[0]?.copyOverride).toStrictEqual(fallbackCopy);

  // Rule 1 matched with copyOverride + 0 candidates, then fallbackAction: no_products clears copyOverride
  const suppressedFallback = checkRules(
    {
      ...withConditions([], { ...offer, variantIds: ["v"], copyOverride: second }),
      fallbackAction: { type: "no_products" },
    },
    context,
  );
  expect(suppressedFallback.usedFallback).toBe(false);
  expect(suppressedFallback.candidates).toEqual([]);
  expect(suppressedFallback).not.toHaveProperty("copyOverride");
});

it("matches TS and WASM on null inventoryQuantity and unsupported metafield JSON arrays", () => {
  const invRuleset = withConditions([{ type: "inventory_level", min: 0 }]);
  expect(
    checkRules(invRuleset, {
      cart: { ...context.cart, lines: [{ ...line, inventoryQuantity: null }] },
      catalog: [{ ...item, inventoryQuantity: null }],
    }).matchedRuleIds,
  ).toEqual([]);

  const weirdRefs = ['[1e500, "x"]', '["\\uD800", "x"]', `${"[".repeat(140)}${"]".repeat(140)}`];
  for (const raw of weirdRefs) {
    const res = checkRules(withConditions([], references), {
      cart: {
        ...context.cart,
        lines: [{ ...line, metafields: [{ ...field, value: raw }] }],
      },
    });
    expect(res.candidates).toEqual([]);
  }
});

it("reports the same L-5 AST limits and operator errors in either backend", () => {
  const rule = (id: string, conditions: readonly Condition[] = []) => ({
    id,
    match: "all" as const,
    conditions,
    action: offer,
  });
  const many: Ruleset = {
    ...withConditions([]),
    rules: Array.from({ length: 257 }, (_, i) => rule(`r${i}`)),
  };
  expect(validateRulesetAst(many)).toEqual(["ruleset exceeds max rule count (256)"]);
  checkError((kernel) => evaluateRulesetWasm(kernel, many, context));
  const atLimit: Ruleset = { ...many, rules: many.rules.slice(0, 256) };
  expect(validateRulesetAst(atLimit)).toEqual([]);
  checkRules(atLimit, context);

  const subtotal: Condition = { type: "cart_subtotal", minCents: 1 };
  const wide: Ruleset = {
    ...withConditions([]),
    rules: [
      rule(
        "a",
        Array.from({ length: 2048 }, () => subtotal),
      ),
      rule("b", [subtotal]),
      rule("c", [subtotal]),
    ],
  };
  expect(validateRulesetAst(wide)).toEqual([
    "rules[1].conditions[0]: ruleset exceeds max AST node count (2048)",
    "rules[2].conditions[0]: ruleset exceeds max AST node count (2048)",
  ]);
  checkError((kernel) => evaluateRulesetWasm(kernel, wide, context));
  checkRules({ ...wide, rules: wide.rules.slice(0, 1) }, context);

  const invalid = withConditions([
    { type: "cart_attribute", key: "gift", operator: "matches" as "in", values: ["x"] },
    { type: "discount_code", operator: "any" as "in", codes: ["x"] },
    { type: "country_code", operator: "all" as "in", countries: ["US"] },
    { type: "group", match: "any", conditions: [] },
    { type: "cart_subtotal", minCents: -1, maxCents: 1.5 },
    { type: "cart_line_count", min: Number.MAX_SAFE_INTEGER + 2 },
    { type: "customer_order_count", min: 0.5, max: -1 },
  ]);
  expect(validateRulesetAst(invalid)).toEqual([
    'rules[0].conditions[0]: invalid operator "matches"',
    'rules[0].conditions[1]: invalid operator "any"',
    'rules[0].conditions[2]: invalid operator "all"',
    "rules[0].conditions[3]: group conditions must be non-empty",
    "rules[0].conditions[4]: minCents must be a non-negative safe integer",
    "rules[0].conditions[4]: maxCents must be a non-negative safe integer",
    "rules[0].conditions[5]: min must be a non-negative safe integer",
    "rules[0].conditions[6]: min must be a non-negative safe integer",
    "rules[0].conditions[6]: max must be a non-negative safe integer",
    "rules[0].conditions[6]: min (0.5) cannot exceed max (-1)",
  ]);
  checkError((kernel) => evaluateRulesetWasm(kernel, invalid, context));
});

it.each([
  ["a negative subtotal", { cart: { ...cart, subtotalCents: -1 } }, "Invalid cart.subtotalCents"],
  [
    "a fractional subtotal",
    { cart: { ...cart, subtotalCents: 1.5 } },
    "Invalid cart.subtotalCents",
  ],
  [
    "an unsafe subtotal",
    { cart: { ...cart, subtotalCents: Number.MAX_SAFE_INTEGER + 2 } },
    "Invalid cart.subtotalCents",
  ],
  [
    "a negative order count",
    { ...context, customer: { orderCount: -1 } },
    "Invalid customer.orderCount",
  ],
  [
    "a fractional order count",
    { ...context, customer: { orderCount: 0.5 } },
    "Invalid customer.orderCount",
  ],
] as const)("fails closed on %s in either backend", (_label, bad, message) => {
  const ruleset = withConditions([{ type: "cart_subtotal", minCents: 0 }]);
  expect(() => evaluateRulesetWasm(ts, ruleset, bad as EvaluationContext)).toThrow(message);
  checkError((kernel) => evaluateRulesetWasm(kernel, ruleset, bad as EvaluationContext));
});
